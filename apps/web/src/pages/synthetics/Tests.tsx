// Synthetics home: every API, browser and mobile test with its last result per location, uptime,
// duration and flakiness, plus the latest CI batches.
import { MOBILE_PLATFORM_LABELS, mobileDeviceLabel } from '@shared/mobiletest';
import type { SyntheticTestSummary } from '@shared/synthetics';
import { clsx } from 'clsx';
import { Activity, Code2, FileUp, FlaskConical, Globe, Pencil, Play, Plus, ShieldCheck, TabletSmartphone, TriangleAlert, Waypoints } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { MultiSelect, SearchInput, SegmentedControl } from '../../components/form';
import { Menu } from '../../components/overlay';
import { StatusPill } from '../../components/status';
import { Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatMs, formatPct } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import type { MonitorStatus } from '../../lib/types';
import { toast } from '../../lib/toast';
import { syntheticsApi, useSyntheticsOverview, type ImportedRecording, type SyntheticsOverview } from './api';
import { BatchStatusBadge, BatchTitle, CiMetaLine, CountsBar, DeviceIcon, deviceLabel, Flakiness, LocationResults, SourceBadge, SyntheticsNav, TestTypeIcon } from './common';
import { ImportRecordingDialog } from './ImportDialog';
import { RunNowDialog } from './RunNow';
import { isMobileTestType, mobileDevicesOf, mobilePlatformOf } from './mobile';

type TypeFilter = 'all' | 'api' | 'browser' | 'mobile';
type StatusFilter = 'all' | 'failing' | 'passing' | 'paused';

export default function SyntheticTests({ mobileOnly = false }: { mobileOnly?: boolean }) {
  useDocumentTitle(mobileOnly ? 'Mobile app tests' : 'Synthetic tests');
  const overview = useSyntheticsOverview();
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const [importing, setImporting] = useState(false);

  const createFromImport = useAction(
    (r: ImportedRecording) =>
      api.createMonitor({
        type: 'browser',
        name: r.name?.trim() || 'Imported browser test',
        enabled: false,
        intervalSeconds: 900,
        config: { ...r.config } as Record<string, unknown>,
      }),
    {
      invalidate: [['synthetics'], ['monitors']],
      success: 'Recording imported. Review the steps, then enable the test.',
      onSuccess: (m) => navigate(`/monitors/${m.id}/edit`),
    },
  );

  const exportAll = async () => {
    try {
      const yaml = await syntheticsApi.exportTests();
      const url = URL.createObjectURL(new Blob([yaml], { type: 'application/yaml' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: 'opsvorn-synthetics.yaml' });
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <div>
      <PageHeader
        title={mobileOnly ? 'Mobile app tests' : 'Synthetic tests'}
        icon={mobileOnly ? <TabletSmartphone /> : <FlaskConical />}
        description={mobileOnly ? 'Configure native Android and iOS journeys for an Appium server or device cloud reachable from your locations.' : 'Multistep API and real-browser tests with screenshots, Web Vitals and traces, plus native mobile journeys through Appium. Run on a schedule, on demand or from CI.'}
        actions={
          <>
            {!mobileOnly && <Button icon={<Code2 />} onClick={() => void exportAll()} title="Download every test as YAML (tests as code)">
              Export YAML
            </Button>}
            {canEdit && (
              <>
                {!mobileOnly && <Button icon={<FileUp />} onClick={() => setImporting(true)}>
                  Import recording
                </Button>}
                {mobileOnly ? <ButtonLink to="/mobile-tests/new" variant="primary" icon={<Plus />}>New mobile test</ButtonLink> : <Menu
                  width="w-64"
                  trigger={({ toggle }) => (
                    <Button variant="primary" icon={<Plus />} onClick={toggle}>
                      New test
                    </Button>
                  )}
                  items={[
                    { label: 'API test', icon: <Waypoints />, hint: 'Chained HTTP requests', href: '/monitors/new?type=api' },
                    { label: 'Browser test', icon: <Globe />, hint: 'Record a user journey', href: '/monitors/new?type=browser' },
                    { label: 'Mobile app test', icon: <TabletSmartphone />, hint: 'Android and iOS journeys', href: '/mobile-tests/new' },
                  ]}
                />}
              </>
            )}
          </>
        }
      />
      <SyntheticsNav />
      <QueryState query={overview}>{(data) => {
        const tests = mobileOnly ? data.tests.filter((t) => isMobileTestType(t.type)) : data.tests;
        return tests.length ? <Overview data={{ ...data, tests }} canEdit={canEdit} mobileOnly={mobileOnly} /> : <Empty canEdit={canEdit} mobileOnly={mobileOnly} onImport={() => setImporting(true)} />;
      }}</QueryState>
      <ImportRecordingDialog
        open={importing}
        onClose={() => setImporting(false)}
        confirmLabel="Create test"
        busy={createFromImport.isPending}
        onImport={(r) => createFromImport.mutate(r)}
      />
    </div>
  );
}

function Empty({ canEdit, onImport, mobileOnly }: { canEdit: boolean; onImport: () => void; mobileOnly: boolean }) {
  return (
    <Card>
      <EmptyState
        icon={mobileOnly ? <TabletSmartphone /> : <FlaskConical />}
        title={mobileOnly ? 'No mobile tests yet' : 'No synthetic tests yet'}
        description={mobileOnly ? 'Create a native Android or iOS journey, select an Appium server and configure the devices and steps to exercise.' : 'Chain API requests with extracted variables, record a browser journey or configure a native mobile app journey.'}
        action={
          canEdit ? (
            <>
              {!mobileOnly && <ButtonLink to="/monitors/new?type=api" icon={<Waypoints />}>
                New API test
              </ButtonLink>}
              {!mobileOnly && <ButtonLink to="/monitors/new?type=browser" variant="primary" icon={<Globe />}>
                New browser test
              </ButtonLink>}
              <ButtonLink to="/mobile-tests/new" variant={mobileOnly ? 'primary' : 'secondary'} icon={<TabletSmartphone />}>New mobile test</ButtonLink>
              {!mobileOnly && <Button icon={<FileUp />} onClick={onImport}>
                Import recording
              </Button>}
            </>
          ) : undefined
        }
      />
    </Card>
  );
}

const failing = (t: SyntheticTestSummary) => t.enabled && (t.status === 'down' || t.lastResults.some((r) => r.status === 'down'));

function Overview({ data, canEdit, mobileOnly }: { data: SyntheticsOverview; canEdit: boolean; mobileOnly: boolean }) {
  const [search, setSearch] = useState('');
  const [type, setType] = useState<TypeFilter>('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [tags, setTags] = useState<string[]>([]);
  const [running, setRunning] = useState<SyntheticTestSummary | null>(null);
  const navigate = useNavigate();
  const names = useMemo(() => new Map(data.locations.map((l) => [l.id, l.name])), [data.locations]);
  const allTags = useMemo(() => [...new Set(data.tests.flatMap((t) => t.tags))].sort(), [data.tests]);

  const counts = {
    failing: data.tests.filter(failing).length,
    paused: data.tests.filter((t) => !t.enabled).length,
    api: data.tests.filter((t) => t.type === 'api').length,
    browser: data.tests.filter((t) => t.type === 'browser').length,
    mobile: data.tests.filter((t) => isMobileTestType(t.type)).length,
    flaky: data.tests.filter((t) => t.flakiness >= 0.05).length,
  };
  const mobileDeviceCount = new Set(data.tests.flatMap((t) => mobileDevicesOf(t).map((d) => `${d.udid ?? ''}|${d.name ?? ''}|${d.version ?? ''}`))).size;
  const withUptime = data.tests.filter((t) => t.uptime !== null);
  const avgUptime = withUptime.length ? withUptime.reduce((a, t) => a + (t.uptime ?? 0), 0) / withUptime.length : null;
  const lastBatch = data.batches[0];

  const q = search.trim().toLowerCase();
  const rows = data.tests.filter((t) => {
    if (type !== 'all' && (type === 'mobile' ? !isMobileTestType(t.type) : t.type !== type)) return false;
    if (status === 'failing' && !failing(t)) return false;
    if (status === 'passing' && (!t.enabled || failing(t))) return false;
    if (status === 'paused' && t.enabled) return false;
    if (tags.length && !tags.every((tag) => t.tags.includes(tag))) return false;
    if (q && !t.name.toLowerCase().includes(q) && !(t.key ?? '').includes(q) && !t.tags.some((tag) => tag.toLowerCase().includes(q))) return false;
    return true;
  });

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Tests" icon={mobileOnly ? <TabletSmartphone /> : <FlaskConical />} value={data.tests.length} sub={`${mobileOnly ? '' : `${counts.browser} browser · ${counts.api} API · `}${counts.mobile} mobile${counts.paused ? ` · ${counts.paused} paused` : ''}`} />
        <Stat
          label="Failing now"
          icon={<TriangleAlert />}
          tone={counts.failing ? 'rose' : 'emerald'}
          value={counts.failing}
          sub={counts.failing ? 'At least one location is failing' : 'Every location is passing'}
        />
        <Stat label="Uptime (24 h)" icon={<ShieldCheck />} tone={avgUptime === null ? 'neutral' : avgUptime >= 0.99 ? 'emerald' : avgUptime >= 0.95 ? 'amber' : 'rose'} value={avgUptime === null ? '—' : formatPct(avgUptime * 100)} sub={`${counts.flaky} flaky test${counts.flaky === 1 ? '' : 's'}`} />
        {mobileOnly ? <Stat label="Configured devices" icon={<TabletSmartphone />} value={mobileDeviceCount} sub={mobileDeviceCount ? 'Across mobile tests' : 'Appium defaults when none are configured'} /> : <Stat
          label="Last CI batch"
          icon={<Activity />}
          to={lastBatch ? `/synthetics/ci/${lastBatch.id}` : '/synthetics/ci'}
          tone={!lastBatch ? 'neutral' : lastBatch.status === 'passed' ? 'emerald' : lastBatch.status === 'failed' ? 'rose' : 'sky'}
          value={lastBatch ? lastBatch.status.charAt(0).toUpperCase() + lastBatch.status.slice(1) : 'None yet'}
          sub={lastBatch ? `${lastBatch.counts.passed}/${lastBatch.counts.total} passed · ${lastBatch.metadata.branch ?? lastBatch.suiteName ?? lastBatch.source}` : 'Run tests from CI with opsvorn-synthetics'}
        />}
      </div>

      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
          <SearchInput value={search} onChange={setSearch} placeholder="Search name, key or tag…" />
          {!mobileOnly && <SegmentedControl
            size="sm"
            value={type}
            onChange={setType}
            options={[
              { value: 'all', label: 'All' },
              { value: 'api', label: 'API', icon: <Waypoints /> },
              { value: 'browser', label: 'Browser', icon: <Globe /> },
              { value: 'mobile', label: 'Mobile', icon: <TabletSmartphone /> },
            ]}
          />}
          <SegmentedControl
            size="sm"
            value={status}
            onChange={setStatus}
            options={[
              { value: 'all', label: 'Any status' },
              { value: 'failing', label: 'Failing', count: counts.failing },
              { value: 'passing', label: 'Passing' },
              { value: 'paused', label: 'Paused', count: counts.paused },
            ]}
          />
          {allTags.length > 0 && (
            <MultiSelect className="w-56" placeholder="Filter by tag…" options={allTags.map((t) => ({ value: t, label: t }))} value={tags} onChange={setTags} />
          )}
        </div>
        {rows.length === 0 ? (
          <EmptyState compact icon={<FlaskConical />} title="No tests match" description="Clear the search or filters to see every test." />
        ) : (
          <Table>
            <THead>
              <TH>Test</TH>
              <TH>Status</TH>
              <TH>Locations</TH>
              <TH className="text-right">Uptime</TH>
              <TH className="text-right max-md:hidden">Avg duration</TH>
              <TH className="text-right max-lg:hidden">Flakiness</TH>
              <TH className="max-lg:hidden">Last run</TH>
              <TH className="w-16" />
            </THead>
            <tbody>
              {rows.map((t) => (
                <TR key={t.id} onClick={() => navigate(mobileOnly ? `/mobile-tests/${t.id}` : `/synthetics/tests/${t.id}`)}>
                  <TD className="max-w-96 min-w-64">
                    <div className="flex items-start gap-2.5">
                      <TestTypeIcon type={t.type} className="mt-0.5 size-4 shrink-0" />
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-medium text-zinc-100">{t.name}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
                          {t.key && <span className="font-mono text-zinc-500">{t.key}</span>}
                          <span>
                            {t.steps} step{t.steps === 1 ? '' : 's'}
                          </span>
                          {(t.devices ?? []).length > 0 && (
                            <span className="inline-flex items-center gap-1" title={(t.devices ?? []).map(deviceLabel).join(', ')}>
                              {(t.devices ?? []).map((d) => (
                                <DeviceIcon key={d} device={d} className="size-3" />
                              ))}
                            </span>
                          )}
                          {mobileDevicesOf(t).length > 0 && <span title={mobileDevicesOf(t).map((d) => mobileDeviceLabel(d, mobilePlatformOf(t))).join(', ')}>
                            {mobileDevicesOf(t).slice(0, 2).map((d) => mobileDeviceLabel(d, mobilePlatformOf(t))).join(', ')}
                            {mobileDevicesOf(t).length > 2 ? ` +${mobileDevicesOf(t).length - 2}` : ''}
                          </span>}
                          {isMobileTestType(t.type) && mobilePlatformOf(t) && <span>{MOBILE_PLATFORM_LABELS[mobilePlatformOf(t)!]}</span>}
                          {t.tags.slice(0, 4).map((tag) => (
                            <span key={tag} className="rounded bg-zinc-800/80 px-1 text-zinc-400">
                              {tag}
                            </span>
                          ))}
                          {t.tags.length > 4 && <span>+{t.tags.length - 4}</span>}
                        </div>
                      </div>
                    </div>
                  </TD>
                  <TD>
                    <StatusPill status={(t.enabled ? t.status : 'paused') as MonitorStatus} />
                  </TD>
                  <TD className="max-w-80">
                    <LocationResults results={t.lastResults} names={names} expected={t.locations} />
                  </TD>
                  <TD className={clsx('tabular text-right', t.uptime === null ? 'text-zinc-600' : t.uptime >= 0.99 ? 'text-emerald-300' : t.uptime >= 0.95 ? 'text-amber-300' : 'text-rose-300')}>
                    {t.uptime === null ? '—' : formatPct(t.uptime * 100)}
                  </TD>
                  <TD className="tabular text-right text-zinc-300 max-md:hidden">{t.avgDurationMs === null ? '—' : formatMs(t.avgDurationMs)}</TD>
                  <TD className="text-right max-lg:hidden">
                    <Flakiness value={t.flakiness} />
                  </TD>
                  <TD className="text-xs whitespace-nowrap text-zinc-400 max-lg:hidden">
                    <RelativeTime value={t.lastRunAt} fallback="Never" />
                  </TD>
                  <TD className="text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                    {canEdit && (
                      <span className="inline-flex gap-0.5">
                        <IconButton label="Run now" size="sm" onClick={() => setRunning(t)}>
                          <Play />
                        </IconButton>
                        <IconButton label="Edit" size="sm" onClick={() => navigate(mobileOnly ? `/mobile-tests/${t.id}/edit` : `/monitors/${t.id}/edit`)}>
                          <Pencil />
                        </IconButton>
                      </span>
                    )}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {!mobileOnly && <SectionCard
        title="Recent CI batches"
        description="Pipelines and on-demand runs. Failing blocking tests fail the build; flaky ones are flagged."
        icon={<Activity />}
        actions={
          <Link to="/synthetics/ci" className="text-xs text-accent-300 hover:text-accent-200">
            All batches →
          </Link>
        }
        bodyClassName="p-0"
      >
        {data.batches.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-zinc-500">
            No batches yet. Use <strong className="font-medium text-zinc-300">Run now</strong> on a test or run <code className="font-mono whitespace-nowrap text-zinc-300">synthetics-ci.ts run</code> in CI.
          </p>
        ) : (
          <ul className="divide-y divide-zinc-800/60">
            {data.batches.map((b) => (
              <li key={b.id}>
                <Link to={`/synthetics/ci/${b.id}`} className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1.5 px-4 py-2.5 transition-colors hover:bg-zinc-800/25 sm:grid-cols-[96px_minmax(0,1fr)_160px_90px]">
                  <BatchStatusBadge status={b.status} />
                  <div className="min-w-0 max-sm:col-span-full max-sm:row-start-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-[13px] text-zinc-200">
                      <SourceBadge source={b.source} />
                      <BatchTitle batch={b} className="min-w-0 flex-1 basis-36" />
                    </div>
                    <CiMetaLine metadata={b.metadata} className="mt-0.5" />
                  </div>
                  <div className="max-sm:hidden">
                    <CountsBar counts={b.counts} />
                    <div className="tabular mt-1 text-[11px] text-zinc-500">
                      {b.counts.passed}/{b.counts.total} passed{b.counts.flaky ? ` · ${b.counts.flaky} flaky` : ''}
                    </div>
                  </div>
                  <span className="text-right text-xs text-zinc-500">
                    <RelativeTime value={b.createdAt} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>}

      {running && <RunNowDialog test={{ id: running.id, name: running.name, type: running.type, locations: running.locations, devices: running.devices ?? [], mobileDevices: mobileDevicesOf(running), platform: mobilePlatformOf(running) }} locations={data.locations} onClose={() => setRunning(null)} />}
    </div>
  );
}
