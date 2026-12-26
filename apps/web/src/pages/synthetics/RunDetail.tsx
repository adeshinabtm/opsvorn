import type { ConsoleEntry, DeviceRunResult, SyntheticRunDetail, SyntheticStepResult } from '@shared/synthetics';
import { MOBILE_PLATFORM_LABELS } from '@shared/mobiletest';
import { clsx } from 'clsx';
import {
  Activity,
  CircleCheck,
  CircleX,
  Clock,
  FileClock,
  Globe,
  Layers,
  ListChecks,
  MapPin,
  MonitorPlay,
  RotateCcw,
  ScrollText,
  Square,
  Terminal,
  TriangleAlert,
  Variable,
  Waypoints,
} from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Tabs } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button, ButtonLink, Card, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { formatDateTime, formatMs } from '../../lib/format';
import NotFound from '../NotFound';
import { CheckDetailsView } from '../monitors/parts';
import { artifactUrl, isLiveStatus, syntheticsApi, useSyntheticRun } from './api';
import { BatchStatusBadge, CiMetaLine, deviceLabel, DeviceIcon, RunStatusBadge, SourceBadge, TestTypeIcon, TriggerBadge } from './common';
import { ConsoleList, Lightbox, RunLogs, StepList, Thumb, VitalsTable, Waterfall, type Shot } from './results';
import { isBrowserDevice, isMobileTestType, mobileInfoOf, mobileRunLabel } from './mobile';

export default function SyntheticRunPage() {
  const { id } = useParams();
  const run = useSyntheticRun(id);
  if ((run.error as { status?: number } | null)?.status === 404) return <NotFound />;
  return <QueryState query={run}>{(data) => <RunView run={data} />}</QueryState>;
}

type Tab = 'steps' | 'network' | 'console' | 'vitals' | 'variables' | 'logs';

function RunView({ run }: { run: SyntheticRunDetail }) {
  useDocumentTitle(`${run.testName} run`);
  const navigate = useNavigate();
  const canRun = useCan('responder');
  const live = isLiveStatus(run.status);
  const d = run.details;
  const devices = d?.devices ?? [];
  const isMobile = isMobileTestType(run.testType);
  const [device, setDevice] = useState<string>(() => devices.find((x) => x.status === 'down')?.device ?? devices[0]?.device ?? '');
  const current: DeviceRunResult | undefined = devices.length > 1 ? devices.find((x) => x.device === device) : isMobile ? devices[0] : undefined;
  const steps: SyntheticStepResult[] = (current?.steps ?? (d?.steps as SyntheticStepResult[] | undefined)) ?? [];
  const pages = current ? (current.pages ?? []) : (d?.pages ?? []);
  const network = (d?.network ?? []).filter((n) => !current || !n.device || n.device === current.device);
  const consoleEntries: ConsoleEntry[] = d?.console ?? (d?.consoleErrors ?? []).map((text) => ({ level: 'error' as const, text, atMs: 0 }));
  const errors = consoleEntries.filter((c) => c.level === 'error').length;
  const failedRequests = network.filter((n) => n.status === 0 || n.status >= 400).length;
  const variables = d?.variables ?? {};
  const isBrowser = run.testType === 'browser';
  const mobileInfo = useMemo(() => mobileInfoOf(current) ?? mobileInfoOf(d), [current, d]);
  const finalShot = current?.screenshot ?? run.artifact;
  const [tab, setTab] = useState<Tab>(live ? 'logs' : 'steps');

  const shots: Shot[] = useMemo(
    () => {
      const list = steps.flatMap((s, i) => (s.screenshot ? [{ src: artifactUrl(s.screenshot)!, title: `Step ${i + 1} · ${s.name}`, caption: s.status === 'failed' ? (s.error ?? 'Failed') : formatMs(s.durationMs) }] : []));
      if (isMobile && finalShot && !steps.some((s) => s.screenshot === finalShot)) list.push({ src: artifactUrl(finalShot)!, title: 'Device screenshot', caption: mobileRunLabel(mobileInfo, current?.device ?? run.device) });
      return list;
    },
    [steps, isMobile, finalShot, mobileInfo, current?.device, run.device],
  );
  const shotIndexOfStep = useMemo(() => {
    const map = new Map<number, number>();
    let n = 0;
    steps.forEach((s, i) => {
      if (s.screenshot) map.set(i, n++);
    });
    return map;
  }, [steps]);
  const [lightbox, setLightbox] = useState<number | null>(null);

  const cancel = useAction(() => syntheticsApi.cancelRun(run.id), { invalidate: [['synthetics']], success: 'Run cancelled' });
  const retryDevice = mobileInfo?.udid || run.device;
  const again = useAction(() => syntheticsApi.runTest(run.testId ?? '', {
    locations: [run.locationId],
    ...(isMobile ? (retryDevice ? { device: retryDevice } : {}) : isBrowserDevice(run.device) ? { devices: [run.device] } : {}),
  }), {
    invalidate: [['synthetics']],
    onSuccess: (res) => {
      const next = res.runs[0];
      if (next) navigate(`/synthetics/runs/${next.id}`);
    },
  });

  const previousDevices = run.lastSuccess?.details?.devices ?? [];
  const previousDevice = previousDevices.find((x) => x.device === (current?.device ?? run.device)) ?? (previousDevices.length === 1 ? previousDevices[0] : undefined);
  const lastSuccessSteps = (isMobile ? previousDevice?.steps : undefined) ?? (run.lastSuccess?.details?.steps as SyntheticStepResult[] | undefined) ?? undefined;
  const failedIndex = steps.findIndex((s) => s.status === 'failed' && !s.allowedFailure);
  const tabs: Array<{ value: Tab; label: string; count?: number | null; icon?: ReactNode }> = [
    { value: 'steps', label: 'Steps', count: steps.length, icon: <ListChecks /> },
    ...(isBrowser || (isMobile && network.length) ? [{ value: 'network' as const, label: 'Network', count: network.length, icon: <Globe /> }] : []),
    ...(isBrowser ? [{ value: 'console' as const, label: 'Console', count: consoleEntries.length, icon: <Terminal /> }] : []),
    ...(isBrowser ? [{ value: 'vitals' as const, label: 'Web Vitals', count: pages.length, icon: <Activity /> }] : []),
    { value: 'variables', label: 'Variables', count: Object.keys(variables).length, icon: <Variable /> },
    ...(run.logs.length || live ? [{ value: 'logs' as const, label: 'Logs', count: run.logs.length, icon: <ScrollText /> }] : []),
  ];

  return (
    <div>
      <PageHeader
        back={{ to: `/synthetics/tests/${run.testId}`, label: run.testName }}
        icon={<TestTypeIcon type={run.testType} />}
        title={
          <span className="flex items-center gap-2">
            {run.testName}
            <span className="font-normal text-zinc-500">run</span>
          </span>
        }
        meta={
          <>
            <RunStatusBadge status={run.status} flaky={run.flaky} blocking={run.blocking} />
            <TriggerBadge trigger={run.trigger} />
            <span className="inline-flex items-center gap-1">
              <MapPin className="size-3.5" /> {run.locationName}
            </span>
            {run.device && (
              <span className="inline-flex items-center gap-1">
                <DeviceIcon device={run.device} className="size-3.5" /> {isMobile ? mobileRunLabel(mobileInfo, run.device) : deviceLabel(run.device)}
              </span>
            )}
            {isMobile && !run.device && mobileInfo && <span className="inline-flex items-center gap-1"><DeviceIcon device={mobileInfo.device ?? 'mobile'} className="size-3.5" /> {mobileRunLabel(mobileInfo)}</span>}
            <span className="inline-flex items-center gap-1">
              <Clock className="size-3.5" /> <RelativeTime value={run.startedAt ?? run.createdAt} />
            </span>
            {run.durationMs !== null && <span className="tabular">{formatMs(run.durationMs)}</span>}
            {run.attempt > 1 && <Badge tone="violet">Attempt {run.attempt}</Badge>}
          </>
        }
        actions={
          <>
            {run.traceId && (
              <ButtonLink to={`/apm/traces/${run.traceId}`} icon={<Waypoints />}>
                Trace
              </ButtonLink>
            )}
            {d?.rumSessionId && (
              <ButtonLink to={`/rum/sessions/${d.rumSessionId}`} icon={<MonitorPlay />}>
                RUM session
              </ButtonLink>
            )}
            {canRun && live && (
              <Button variant="danger" icon={<Square />} loading={cancel.isPending} onClick={() => cancel.mutate()}>
                Cancel
              </Button>
            )}
            {canRun && !live && run.trigger !== 'preview' && run.testId && (
              <Button variant="primary" icon={<RotateCcw />} loading={again.isPending} onClick={() => again.mutate()}>
                Run again
              </Button>
            )}
          </>
        }
      />

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-5">
          <Outcome run={run} />

          {devices.length > 1 && (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-xs text-zinc-500">Device</span>
              <SegmentedControl
                value={device}
                onChange={setDevice}
                options={devices.map((x) => ({
                  value: x.device,
                  label: isMobile ? mobileRunLabel(mobileInfoOf(x), x.device) : deviceLabel(x.device),
                  icon: x.status === 'up' ? <CircleCheck className="text-emerald-400" /> : <CircleX className="text-rose-400" />,
                }))}
              />
              {current && <span className="tabular text-xs text-zinc-500">{formatMs(current.durationMs)}</span>}
              {current?.status === 'down' && <span className="truncate text-xs text-rose-300">{current.message}</span>}
            </div>
          )}

          {!live && run.lastSuccess && failedIndex >= 0 && (
            <Compare run={run} failed={steps[failedIndex]!} failedIndex={failedIndex} previous={lastSuccessSteps} finalShot={current?.screenshot ?? run.artifact} />
          )}
          {isMobile && finalShot && !live && !steps.some((s) => s.screenshot === finalShot) && (
            <SectionCard title="Device screenshot" icon={<MonitorPlay />}>
              <Thumb name={finalShot} alt="Device screenshot" contain className="h-64 w-36" onOpen={() => setLightbox(shots.length - 1)} />
            </SectionCard>
          )}

          {!d && !live ? (
            <Card>
              <EmptyState compact icon={<FileClock />} title="No results recorded" description={run.status === 'cancelled' ? 'The run was cancelled before it produced results.' : run.message || 'The run finished without details.'} />
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <Tabs tabs={tabs} value={tabs.some((t) => t.value === tab) ? tab : 'steps'} onChange={setTab} className="px-3" />
              {tab === 'steps' &&
                (steps.length ? (
                  <StepList
                    key={current?.device ?? ''}
                    steps={steps}
                    previous={lastSuccessSteps}
                    onShot={(i) => setLightbox(shotIndexOfStep.get(i) ?? null)}
                    mobile={isMobile}
                    baseline={live || run.trigger === 'preview' || isMobile ? undefined : { runId: run.id, ...(current && isBrowserDevice(current.device) ? { device: current.device } : {}) }}
                  />
                ) : live ? (
                  <LiveHint />
                ) : d ? (
                  <div className="p-4">
                    <CheckDetailsView status={run.status === 'passed' ? 'up' : 'down'} latencyMs={run.durationMs ?? 0} message={run.message} details={d} screenshot={isMobile ? undefined : artifactUrl(run.artifact)} compactHeader />
                  </div>
                ) : null)}
              {tab === 'network' && <Waterfall entries={network} stepNames={steps.map((s) => s.name)} />}
              {tab === 'console' && <ConsoleList entries={consoleEntries} />}
              {tab === 'vitals' && <VitalsTable pages={pages} />}
              {tab === 'variables' && <VariablesTable values={variables} />}
              {tab === 'logs' && (live && !run.logs.length ? <LiveHint /> : <RunLogs logs={run.logs} startedAt={run.startedAt} />)}
            </Card>
          )}
        </div>

        <aside className="space-y-5">
          <SectionCard title="Run">
            <DescriptionList
              className="text-xs"
              items={[
                ['Test', <Link to={`/synthetics/tests/${run.testId}`} className="text-accent-300 hover:text-accent-200">{run.testName}</Link>],
                ['Status', <RunStatusBadge status={run.status} flaky={run.flaky} blocking={run.blocking} />],
                ['Trigger', <TriggerBadge trigger={run.trigger} />],
                ['Location', run.locationName],
                run.device && ['Device', isMobile ? mobileRunLabel(mobileInfo, run.device) : deviceLabel(run.device)],
                isMobile && mobileInfo?.platform && ['Platform', MOBILE_PLATFORM_LABELS[mobileInfo.platform]],
                isMobile && mobileInfo?.version && ['OS version', mobileInfo.version],
                isMobile && mobileInfo?.udid && ['UDID', <span className="font-mono break-all">{mobileInfo.udid}</span>],
                isMobile && mobileInfo?.appId && ['App ID', <span className="font-mono break-all">{mobileInfo.appId}</span>],
                isMobile && mobileInfo?.appVersion && ['App version', mobileInfo.appVersion],
                isMobile && mobileInfo?.session && ['Appium session', <span className="font-mono break-all">{mobileInfo.session}</span>],
                ['Queued', formatDateTime(run.createdAt)],
                run.startedAt && ['Started', formatDateTime(run.startedAt)],
                run.finishedAt && ['Finished', formatDateTime(run.finishedAt)],
                run.durationMs !== null && ['Duration', <span className="tabular">{formatMs(run.durationMs)}</span>],
                run.attempt > 1 && ['Attempt', run.attempt],
                run.createdBy && ['Started by', run.createdBy],
                d?.synthetics?.userAgent && ['User agent', <span className="font-mono text-[11px] text-zinc-400">{d.synthetics.userAgent}</span>],
                run.traceId && [
                  'Trace',
                  <Link to={`/apm/traces/${run.traceId}`} className="font-mono text-accent-300 hover:text-accent-200">
                    {run.traceId.slice(0, 16)}…
                  </Link>,
                ],
                d?.fragileSteps ? ['Fragile steps', <span className="text-amber-300">{d.fragileSteps}</span>] : null,
                failedRequests > 0 && ['Failed requests', <span className="text-rose-300">{failedRequests}</span>],
                errors > 0 && ['Console errors', <span className="text-rose-300">{errors}</span>],
              ]}
            />
          </SectionCard>

          {run.batch && (
            <SectionCard
              title={run.batch.suiteName ? `Suite · ${run.batch.suiteName}` : run.batch.source === 'ci' ? 'CI batch' : 'Batch'}
              icon={<Layers />}
              actions={
                <Link to={`/synthetics/ci/${run.batch.id}`} className="text-xs text-accent-300 hover:text-accent-200">
                  Open
                </Link>
              }
            >
              <div className="space-y-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <BatchStatusBadge status={run.batch.status} />
                  <SourceBadge source={run.batch.source} />
                  <span className="tabular text-zinc-400">
                    {run.batch.counts.passed}/{run.batch.counts.total} passed
                  </span>
                </div>
                <CiMetaLine metadata={run.batch.metadata} />
              </div>
            </SectionCard>
          )}
        </aside>
      </div>

      {lightbox !== null && <Lightbox shots={shots} index={lightbox} onIndex={setLightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
}

function LiveHint() {
  return (
    <div className="flex items-center justify-center gap-2 px-4 py-10 text-xs text-zinc-500">
      <Spinner className="size-3.5" /> Waiting for the run to report…
    </div>
  );
}

function Outcome({ run }: { run: SyntheticRunDetail }) {
  const live = isLiveStatus(run.status);
  if (live)
    return (
      <div className="flex items-center gap-3 rounded-lg border border-sky-500/25 bg-sky-500/[0.06] px-4 py-3">
        <Spinner className="size-4 text-sky-300" />
        <div className="min-w-0">
          <div className="text-sm font-medium text-sky-100">{run.status === 'queued' ? 'Waiting for a runner' : 'Running'}</div>
          <div className="text-xs text-sky-200/70">{run.status === 'queued' ? `Queued at ${run.locationName}.` : `Started ${formatDateTime(run.startedAt ?? run.createdAt)}. Results appear here when it finishes.`}</div>
        </div>
      </div>
    );
  if (run.status === 'passed')
    return (
      <div className="flex items-start gap-3 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-3">
        <CircleCheck className="mt-0.5 size-5 shrink-0 text-emerald-400" />
        <div className="min-w-0">
          <div className="text-sm font-medium text-emerald-100">{run.flaky ? 'Passed after a retry' : 'Test passed'}</div>
          <div className="text-xs break-words text-emerald-200/70">{run.message || 'Every step passed.'}</div>
        </div>
      </div>
    );
  if (run.status === 'cancelled')
    return (
      <div className="flex items-start gap-3 rounded-lg border border-zinc-700 bg-zinc-900/60 px-4 py-3">
        <Square className="mt-0.5 size-4 shrink-0 text-zinc-400" />
        <div className="text-sm text-zinc-300">{run.message || 'The run was cancelled.'}</div>
      </div>
    );
  return (
    <div className="flex items-start gap-3 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-4 py-3">
      {run.status === 'error' ? <TriangleAlert className="mt-0.5 size-5 shrink-0 text-amber-400" /> : <CircleX className="mt-0.5 size-5 shrink-0 text-rose-400" />}
      <div className="min-w-0">
        <div className="text-sm font-medium text-rose-100">
          {run.status === 'error' ? 'The run could not complete' : 'Test failed'}
          {!run.blocking && <span className="ml-2 text-xs font-normal text-zinc-400">non-blocking: did not fail the batch</span>}
        </div>
        <div className="mt-0.5 font-mono text-xs break-words whitespace-pre-wrap text-rose-200/80">{run.message}</div>
      </div>
    </div>
  );
}

/** The failing step next to the same step of the last passing run. */
function Compare({
  run,
  failed,
  failedIndex,
  previous,
  finalShot,
}: {
  run: SyntheticRunDetail;
  failed: SyntheticStepResult;
  failedIndex: number;
  previous?: SyntheticStepResult[];
  finalShot: string | null | undefined;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const mobile = isMobileTestType(run.testType);
  const prevStep = previous?.[failedIndex];
  const now = failed.screenshot ?? finalShot ?? null;
  const before = (prevStep?.name === failed.name ? prevStep.screenshot : undefined) ?? null;
  if (!now && !before) return null;
  const shots: Shot[] = [];
  if (before) shots.push({ src: artifactUrl(before)!, title: `Last success · step ${failedIndex + 1}`, caption: formatDateTime(run.lastSuccess!.createdAt) });
  if (now) shots.push({ src: artifactUrl(now)!, title: `This run · step ${failedIndex + 1}`, caption: failed.error });
  return (
    <SectionCard
      title={`Step ${failedIndex + 1} failed: ${failed.name}`}
      description="This run next to the last passing run at the same location."
      icon={<TriangleAlert />}
      actions={
        <Link to={`/synthetics/runs/${run.lastSuccess!.id}`} className="text-xs text-accent-300 hover:text-accent-200">
          Last success
        </Link>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {[
          { name: before, label: 'Last success', sub: <RelativeTime value={run.lastSuccess!.createdAt} />, tone: 'text-emerald-300' },
          { name: now, label: 'This run', sub: failed.error, tone: 'text-rose-300' },
        ].map((c, i) => (
          <div key={c.label} className="min-w-0 space-y-1.5">
            <div className="flex items-baseline gap-2 text-xs">
              <span className={clsx('shrink-0 font-medium', c.tone)}>{c.label}</span>
              <span className="min-w-0 truncate text-zinc-500" title={typeof c.sub === 'string' ? c.sub : undefined}>
                {c.sub}
              </span>
            </div>
            {c.name ? (
              <Thumb name={c.name} alt={c.label} contain={mobile} className={mobile ? 'h-64 w-full' : 'aspect-[16/10] w-full'} onOpen={() => setOpen(before ? i : 0)} />
            ) : (
              <div className="flex aspect-[16/10] w-full items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-600">No screenshot</div>
            )}
          </div>
        ))}
      </div>
      {open !== null && <Lightbox shots={shots} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </SectionCard>
  );
}

function VariablesTable({ values }: { values: Record<string, string> }) {
  const entries = Object.entries(values);
  if (!entries.length) return <p className="px-4 py-6 text-center text-xs text-zinc-500">The run set no variables.</p>;
  return (
    <dl className="grid grid-cols-[minmax(160px,max-content)_1fr] gap-x-6 gap-y-1.5 px-4 py-3 font-mono text-xs">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-sky-300">{k}</dt>
          <dd className={clsx('break-all', v.startsWith('••') ? 'text-zinc-500' : 'text-zinc-200')}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

