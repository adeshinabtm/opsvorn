import { clsx } from 'clsx';
import { CalendarClock, Copy, Download, EllipsisVertical, FileCode2, FileUp, Gauge, History, Pencil, Play, Plus, Settings2, ShieldCheck, Trash2, Webhook, User as UserIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Tabs, Table, TD, TH, THead, TR, RelativeTime } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { pluralize } from '../../lib/format';
import type { LoadTestListItem, RunListItem } from '@shared/loadtest';
import { downloadText } from '../monitors/util';
import { AllowlistTab, SettingsTab } from './Admin';
import { isActive, loadApi, paths, useAllRuns, useLoadTests } from './api';
import { ImportDialog } from './ImportDialog';
import { RunDialog } from './RunDialog';
import { describeCron, fmtCount, fmtMs, fmtRate, fmtRps, fmtSec, ProgressBar, RunBadge, RunLink, RunSparkline } from './util';

type Tab = 'tests' | 'runs' | 'allowlist' | 'settings';
const TABS: Tab[] = ['tests', 'runs', 'allowlist', 'settings'];

export default function Home() {
  useDocumentTitle('Load tests');
  const [params, setParams] = useSearchParams();
  const tab = (TABS as string[]).includes(params.get('tab') ?? '') ? (params.get('tab') as Tab) : 'tests';
  const canEdit = useCan('responder');
  const tests = useLoadTests();
  const runs = useAllRuns();
  const [importOpen, setImportOpen] = useState(false);
  const setTab = (t: Tab) => setParams(t === 'tests' ? {} : { tab: t }, { replace: true });
  const active = runs.data?.filter((r) => isActive(r.status)).length ?? 0;

  return (
    <>
      <PageHeader
        title="Load tests"
        icon={<Gauge />}
        description="Virtual-user and arrival-rate load tests with pass/fail thresholds, live results next to your APM traces, and run-to-run regressions."
        actions={
          canEdit && (
            <>
              <Button icon={<FileUp />} onClick={() => setImportOpen(true)}>
                Import
              </Button>
              <ButtonLink to="/load-tests/new" variant="primary" icon={<Plus />}>
                New load test
              </ButtonLink>
            </>
          )
        }
      />
      <ImportDialog open={importOpen} onClose={() => setImportOpen(false)} />
      <Tabs<Tab>
        className="mb-5"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'tests', label: 'Tests', icon: <Gauge />, count: tests.data?.length ?? null },
          { value: 'runs', label: 'Runs', icon: <History />, count: active || null },
          { value: 'allowlist', label: 'Allowlist', icon: <ShieldCheck /> },
          { value: 'settings', label: 'Settings', icon: <Settings2 /> },
        ]}
      />
      {tab === 'tests' && <TestsTab onImport={() => setImportOpen(true)} />}
      {tab === 'runs' && <RunsTab />}
      {tab === 'allowlist' && <AllowlistTab />}
      {tab === 'settings' && <SettingsTab />}
    </>
  );
}

// ---------------------------------------------------------------- tests

function TestsTab({ onImport }: { onImport: () => void }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const query = useLoadTests();
  const runs = useAllRuns();
  const services = useServices();
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const [runTarget, setRunTarget] = useState<string | null>(null);
  const serviceName = useMemo(() => new Map((services.data ?? []).map((s) => [s.id, s.name])), [services.data]);
  const list = query.data ?? [];
  const tags = useMemo(() => [...new Set(list.flatMap((t) => t.tags))].sort(), [list]);
  const filtered = list.filter((t) => {
    if (tag && !t.tags.includes(tag)) return false;
    const q = search.trim().toLowerCase();
    return !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q) || t.tags.some((x) => x.includes(q));
  });

  const start = useAction((id: string) => loadApi.start(id, {}), {
    invalidate: ['load-tests', 'load-test-runs'],
    onSuccess: (run) => navigate(paths.run(run.id)),
  });
  const clone = useAction((id: string) => loadApi.clone(id), { invalidate: ['load-tests'], success: 'Test cloned', onSuccess: (t) => navigate(paths.test(t.id)) });
  const remove = useAction((id: string) => loadApi.remove(id), { invalidate: ['load-tests', 'load-test-runs'], success: 'Test deleted' });
  const exportTest = useAction(async (t: LoadTestListItem) => {
    const data = await loadApi.exportTest(t.id);
    downloadText(`${slug(t.name)}.opsvorn-loadtest.json`, JSON.stringify(data, null, 2), 'application/json');
  });

  if (query.isLoading) return <LoadingState />;
  if (query.error && !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!list.length)
    return (
      <Card>
        <EmptyState
          icon={<Gauge />}
          title="No load tests yet"
          description="Model real traffic with virtual users or arrival rates, set pass/fail thresholds, and watch latency, errors and your service's traces live while it runs. Start from scratch, a template, or import a curl command, HAR, OpenAPI spec, Postman collection or an existing monitor."
          action={
            canEdit && (
              <>
                <ButtonLink to="/load-tests/new" variant="primary" icon={<Plus />}>
                  New load test
                </ButtonLink>
                <Button icon={<FileUp />} onClick={onImport}>
                  Import
                </Button>
              </>
            )
          }
        />
      </Card>
    );

  const week = Date.now() - 7 * 86_400_000;
  const recent = (runs.data ?? []).filter((r) => r.startedAt && Date.parse(r.startedAt) >= week && !isActive(r.status));
  const judged = recent.filter((r) => r.result);
  const passed = judged.filter((r) => r.result === 'passed').length;
  const running = (runs.data ?? []).filter((r) => isActive(r.status));
  const scheduled = list.filter((t) => t.schedule?.enabled).length;

  return (
    <>
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Load tests" value={list.length} sub={scheduled ? `${scheduled} on a schedule` : 'None scheduled'} icon={<Gauge />} />
        <Stat label="Running now" value={running.length} tone={running.length ? 'sky' : 'neutral'} sub={running.length ? running.map((r) => r.testName).join(', ') : 'Idle'} icon={<Play />} />
        <Stat label="Runs · 7 days" value={recent.length} sub={judged.length ? `${passed} passed · ${judged.length - passed} failed` : 'No judged runs'} icon={<History />} to={paths.runs} />
        <Stat
          label="Pass rate · 7 days"
          value={judged.length ? `${Math.round((passed / judged.length) * 100)}%` : '—'}
          tone={!judged.length ? 'neutral' : passed === judged.length ? 'emerald' : passed / judged.length >= 0.8 ? 'amber' : 'rose'}
          sub="Runs judged by thresholds"
          icon={<ShieldCheck />}
        />
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search tests…" className="w-full sm:w-64" />
        {tags.length > 0 && <Select value={tag} onChange={(e) => setTag(e.target.value)} placeholder="All tags" options={tags.map((t) => ({ value: t, label: `#${t}` }))} className="w-40" />}
      </div>
      <Card>
        {!filtered.length ? (
          <EmptyState compact title="No tests match" description="Try another search or tag." />
        ) : (
          <Table>
            <THead>
              <TH>Test</TH>
              <TH className="hidden md:table-cell">Load</TH>
              <TH>Last run</TH>
              <TH className="hidden lg:table-cell">p95 · recent runs</TH>
              <TH className="hidden xl:table-cell">Schedule</TH>
              <TH className="w-20" />
            </THead>
            <tbody>
              {filtered.map((t) => (
                <TR key={t.id} onClick={() => navigate(paths.test(t.id))}>
                  <TD>
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium text-zinc-100">{t.name}</span>
                      {t.kind === 'script' && (
                        <Badge tone="slate" icon={<FileCode2 />} className="shrink-0">
                          k6
                        </Badge>
                      )}
                      {t.running > 0 && (
                        <Badge tone="sky" className="shrink-0">
                          <span className="size-1.5 animate-pulse rounded-full bg-sky-400" />
                          Running
                        </Badge>
                      )}
                    </div>
                    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-zinc-500">
                      {t.serviceId && serviceName.get(t.serviceId) && <span>{serviceName.get(t.serviceId)}</span>}
                      {t.tags.map((x) => (
                        <span key={x} className="text-zinc-500">
                          #{x}
                        </span>
                      ))}
                      {!t.serviceId && !t.tags.length && t.description && <span className="max-w-md truncate">{t.description}</span>}
                    </div>
                  </TD>
                  <TD className="hidden whitespace-nowrap text-zinc-300 md:table-cell">
                    <span className="tabular">{fmtCount(t.maxVus)}</span> <span className="text-zinc-500">VUs ·</span> <span className="tabular">{fmtSec(t.durationSec)}</span>
                    {t.scenarios > 1 && <span className="text-zinc-500"> · {pluralize(t.scenarios, 'scenario')}</span>}
                  </TD>
                  <TD>
                    {t.lastRun ? (
                      <div className="flex flex-col items-start gap-1">
                        <div className="flex items-center gap-2">
                          <RunBadge run={t.lastRun} />
                          <RunLink run={t.lastRun} className="text-xs" />
                        </div>
                        <span className="text-xs text-zinc-500">
                          <RelativeTime value={t.lastRun.startedAt ?? t.lastRun.createdAt} />
                          {t.lastRun.p95 !== null && ` · p95 ${fmtMs(t.lastRun.p95)}`}
                        </span>
                      </div>
                    ) : (
                      <span className="text-xs text-zinc-500">Never run</span>
                    )}
                  </TD>
                  <TD className="hidden lg:table-cell">
                    <RunSparkline runs={t.recent} />
                  </TD>
                  <TD className="hidden text-xs xl:table-cell">
                    {t.schedule?.enabled ? (
                      <div className="flex flex-col">
                        <span className="inline-flex items-center gap-1.5 text-zinc-300" title={`${t.schedule.cron} (${t.schedule.timezone})`}>
                          <CalendarClock className="size-3.5 text-zinc-500" />
                          {describeCron(t.schedule.cron)}
                        </span>
                        {t.nextRunAt && (
                          <span className="text-zinc-500">
                            next <RelativeTime value={t.nextRunAt} />
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-zinc-600">Manual</span>
                    )}
                  </TD>
                  <TD className="text-right">
                    <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                      {canEdit && (
                        <IconButton label="Run now" size="sm" onClick={() => start.mutate(t.id)} disabled={start.isPending}>
                          <Play />
                        </IconButton>
                      )}
                      <Menu
                        trigger={({ toggle }) => (
                          <IconButton label="Test actions" size="sm" onClick={toggle}>
                            <EllipsisVertical />
                          </IconButton>
                        )}
                        items={[
                          ...(canEdit
                            ? [
                                { label: 'Run with options…', icon: <Play />, onClick: () => setRunTarget(t.id) },
                                { label: 'Edit', icon: <Pencil />, onClick: () => navigate(paths.edit(t.id)) },
                                { label: 'Clone', icon: <Copy />, onClick: () => clone.mutate(t.id) },
                              ]
                            : []),
                          { label: 'Export JSON', icon: <Download />, onClick: () => exportTest.mutate(t) },
                          ...(canEdit
                            ? [
                                'divider' as const,
                                {
                                  label: 'Delete',
                                  icon: <Trash2 />,
                                  danger: true,
                                  disabled: t.running > 0,
                                  hint: t.running > 0 ? 'Stop the running test first' : undefined,
                                  onClick: async () => {
                                    const ok = await confirmDialog({
                                      title: `Delete ${t.name}?`,
                                      message: 'The test and all of its runs and results are deleted.',
                                      confirmLabel: 'Delete test',
                                      danger: true,
                                    });
                                    if (ok) remove.mutate(t.id);
                                  },
                                },
                              ]
                            : []),
                        ]}
                      />
                    </div>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {runTarget && <RunDialog testId={runTarget} open onClose={() => setRunTarget(null)} />}
    </>
  );
}

export function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'load-test'
  );
}

// ---------------------------------------------------------------- runs

type RunFilter = 'all' | 'active' | 'passed' | 'failed';

function RunsTab() {
  const query = useAllRuns();
  const [filter, setFilter] = useState<RunFilter>('all');
  const all = query.data ?? [];
  const counts = {
    all: all.length,
    active: all.filter((r) => isActive(r.status)).length,
    passed: all.filter((r) => r.result === 'passed').length,
    failed: all.filter((r) => r.result === 'failed' || r.status === 'error').length,
  };
  const list = all
    .filter((r) =>
      filter === 'active' ? isActive(r.status) : filter === 'passed' ? r.result === 'passed' : filter === 'failed' ? r.result === 'failed' || r.status === 'error' : true,
    )
    .sort((a, b) => Number(isActive(b.status)) - Number(isActive(a.status)));
  if (query.isLoading) return <LoadingState />;
  if (query.error && !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return (
    <>
      <div className="mb-3">
        <SegmentedControl<RunFilter>
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All', count: counts.all },
            { value: 'active', label: 'Active', count: counts.active, icon: <span className="size-1.5 rounded-full bg-sky-400" /> },
            { value: 'passed', label: 'Passed', count: counts.passed, icon: <span className="size-1.5 rounded-full bg-emerald-400" /> },
            { value: 'failed', label: 'Failed', count: counts.failed, icon: <span className="size-1.5 rounded-full bg-rose-500" /> },
          ]}
        />
      </div>
      <Card>
        {!list.length ? (
          <EmptyState compact icon={<History />} title={all.length ? 'No runs match' : 'No runs yet'} description={all.length ? 'Pick another filter.' : 'Runs of every load test show up here.'} />
        ) : (
          <RunsTable runs={list} showTest />
        )}
      </Card>
    </>
  );
}

const TRIGGER_ICON = { manual: <UserIcon />, schedule: <CalendarClock />, api: <Webhook /> };

/** Runs of one or all tests: result, load and latency at a glance. */
export function RunsTable({ runs, showTest, baselineId, onRowClick }: { runs: RunListItem[]; showTest?: boolean; baselineId?: string | null; onRowClick?: (run: RunListItem) => void }) {
  const navigate = useNavigate();
  return (
    <Table>
      <THead>
        <TH>Run</TH>
        <TH>Result</TH>
        <TH className="hidden md:table-cell">Started</TH>
        <TH className="hidden sm:table-cell">Duration</TH>
        <TH className="text-right">Requests</TH>
        <TH className="hidden text-right lg:table-cell">Throughput</TH>
        <TH className="text-right">p95</TH>
        <TH className="hidden text-right md:table-cell">Errors</TH>
        <TH priority={3} className="hidden text-right 2xl:table-cell">Peak VUs</TH>
      </THead>
      <tbody>
        {runs.map((r) => {
          const live = isActive(r.status);
          return (
            <TR key={r.id} onClick={() => (onRowClick ? onRowClick(r) : navigate(paths.run(r.id)))}>
              <TD>
                <div className="flex max-w-[30rem] min-w-0 items-center gap-2">
                  <RunLink run={r} />
                  {showTest && <span className="truncate text-zinc-300">{r.testName}</span>}
                  {baselineId === r.id && (
                    <Badge tone="violet" className="shrink-0">
                      Baseline
                    </Badge>
                  )}
                  {r.mode === 'breakpoint' && (
                    <Badge tone="amber" className="shrink-0">
                      Breakpoint
                    </Badge>
                  )}
                </div>
                <div className="mt-0.5 flex max-w-[30rem] min-w-0 items-center gap-1.5 text-xs text-zinc-500 [&_svg]:size-3 [&_svg]:shrink-0" title={r.note ?? undefined}>
                  {TRIGGER_ICON[r.trigger]}
                  <span className="truncate">
                    {r.trigger === 'schedule' ? 'Scheduled' : r.trigger === 'api' ? `API${r.startedByName ? ` · ${r.startedByName}` : ''}` : (r.startedByName ?? 'Manual')}
                    {r.version && <span className="font-mono"> · {r.version}</span>}
                    {r.note && <span> · {r.note}</span>}
                  </span>
                </div>
              </TD>
              <TD>
                <RunBadge run={r} />
              </TD>
              <TD className="hidden text-xs whitespace-nowrap text-zinc-400 md:table-cell">
                <RelativeTime value={r.startedAt ?? r.createdAt} />
              </TD>
              <TD className="hidden text-xs whitespace-nowrap text-zinc-400 sm:table-cell">
                {live && r.progress ? (
                  <div className="w-28">
                    <div className="tabular mb-1 text-zinc-300">
                      {fmtSec(r.progress.elapsed)} / {fmtSec(r.progress.planned)}
                    </div>
                    <ProgressBar value={r.progress.elapsed} max={r.progress.planned} tone={r.progress.stopping ? 'amber' : 'sky'} />
                  </div>
                ) : (
                  fmtSec(r.durationSec)
                )}
              </TD>
              <TD className="tabular text-right whitespace-nowrap text-zinc-300">{fmtCount(r.reqs)}</TD>
              <TD className="tabular hidden text-right whitespace-nowrap text-zinc-300 lg:table-cell">{fmtRps(live && r.progress ? r.progress.rps : r.rps)}</TD>
              <TD className="tabular text-right whitespace-nowrap text-zinc-100">{fmtMs(live && r.progress ? r.progress.p95 : r.p95)}</TD>
              <TD className={clsx('tabular hidden text-right whitespace-nowrap md:table-cell', (r.failRate ?? 0) > 0.01 ? 'text-rose-300' : 'text-zinc-400')}>{fmtRate(r.failRate)}</TD>
              <TD priority={3} className="tabular hidden text-right whitespace-nowrap text-zinc-400 2xl:table-cell">{fmtCount(live && r.progress ? r.progress.vus : r.vusMax)}</TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}
