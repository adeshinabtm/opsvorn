// One synthetic test: uptime and duration per location, every result (scheduled, run now, CI,
// test runs) with filters, the suites it belongs to and how to run it from CI.
import type { DeviceId, RunTrigger, SyntheticRunSummary } from '@shared/synthetics';
import { MOBILE_PLATFORM_LABELS, mobileDeviceLabel } from '@shared/mobiletest';
import { clsx } from 'clsx';
import { BellRing, Code2, ExternalLink, FlaskConical, Layers, MapPin, Pencil, Play, Terminal } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { getNiceTickValues } from 'recharts';
import { CHART_COLORS } from '../../components/charts';
import { CopyButton, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Select, SegmentedControl } from '../../components/form';
import { StatusPill } from '../../components/status';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatMs, formatPct } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { MonitorStatus } from '../../lib/types';
import NotFound from '../NotFound';
import { syntheticsApi, useSyntheticTest, useTestResults, type StatsWindow, type TestDetailResponse } from './api';
import { DeviceBadge, deviceLabel, RunStatusBadge, shortLocation, TestTypeBadge, TestTypeIcon, TriggerBadge } from './common';
import { RunNowDialog } from './RunNow';
import { isMobileTestType, isSyntheticTestType, mobileDevicesOf, mobilePlatformOf } from './mobile';

const WINDOWS: Array<{ value: StatsWindow; label: string }> = [
  { value: '1h', label: '1h' },
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
];

const cliCommand = (key: string) => `npx tsx scripts/synthetics-ci.ts run --test ${key}`;

const RULE_LABEL = { blocking: 'Blocking', non_blocking: 'Non-blocking', skipped: 'Skipped' } as const;

export default function SyntheticTestDetail({ mobileArea = false }: { mobileArea?: boolean }) {
  const { id } = useParams();
  const [window, setWindow] = useState<StatsWindow>('24h');
  const test = useSyntheticTest(id, window);
  if ((test.error as { status?: number } | null)?.status === 404) return <NotFound />;
  return (
    <QueryState query={test}>
      {(data) => mobileArea && !isMobileTestType(data.test.type) ? <NotFound /> : <Detail data={data} window={window} setWindow={setWindow} refetching={test.isFetching && test.isPlaceholderData} mobileArea={mobileArea} />}
    </QueryState>
  );
}

function every(seconds: number): string {
  if (seconds % 3600 === 0) return `every ${seconds / 3600} h`;
  if (seconds % 60 === 0) return `every ${seconds / 60} min`;
  return `every ${seconds} s`;
}

function Detail({ data, window, setWindow, refetching, mobileArea }: { data: TestDetailResponse; window: StatsWindow; setWindow: (w: StatsWindow) => void; refetching: boolean; mobileArea: boolean }) {
  const t = data.test;
  const type = isSyntheticTestType(t.type) ? t.type : 'api';
  useDocumentTitle(t.name);
  const canEdit = useCan('responder');
  const [running, setRunning] = useState(false);
  const names = useMemo(() => new Map(data.locations.map((l) => [l.id, l.name])), [data.locations]);
  const devices = (type === 'browser' ? ((t.config.devices as DeviceId[] | undefined) ?? []) : []) as DeviceId[];
  const mobileDevices = isMobileTestType(type) ? mobileDevicesOf(t.config) : [];
  const platform = mobilePlatformOf(t.config);
  const steps = Array.isArray(t.config.steps) ? t.config.steps.length : 0;
  const appId = typeof t.config.appId === 'string' ? t.config.appId : undefined;

  const series = useMemo(() => {
    const byLoc = new Map<string, Array<[number, number | null]>>();
    for (const p of data.stats.series) {
      const list = byLoc.get(p.locationId) ?? [];
      list.push([new Date(p.t).getTime(), Math.round(p.avgMs)]);
      byLoc.set(p.locationId, list);
    }
    return [...byLoc.entries()].map(([loc, points], i) => ({ key: loc, label: names.get(loc) ?? loc, points, color: CHART_COLORS[i % CHART_COLORS.length] }));
  }, [data.stats.series, names]);
  const markers = useMemo(
    () =>
      data.stats.series
        .filter((p) => p.up < p.n)
        .slice(-40)
        .map((p) => ({ at: new Date(p.t).getTime(), label: `${p.n - p.up} failed · ${names.get(p.locationId) ?? p.locationId}`, color: '#f43f5e' })),
    [data.stats.series, names],
  );
  // Headroom above the slowest point so failure labels at the top don't sit on the line.
  const yMax = useMemo(() => {
    const peak = Math.max(0, ...series.flatMap((s) => s.points.map(([, v]) => v ?? 0)));
    if (!markers.length || !peak) return undefined;
    const ticks = getNiceTickValues([0, peak * 1.25], 5, true);
    return ticks[ticks.length - 1];
  }, [series, markers.length]);

  const exportOne = async () => {
    try {
      const yaml = await syntheticsApi.exportTests([t.id]);
      const url = URL.createObjectURL(new Blob([yaml], { type: 'application/yaml' }));
      Object.assign(document.createElement('a'), { href: url, download: `${data.key ?? 'test'}.yaml` }).click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <div>
      <PageHeader
        back={{ to: mobileArea ? '/mobile-tests' : '/synthetics', label: mobileArea ? 'Mobile app tests' : 'Synthetic tests' }}
        icon={<TestTypeIcon type={type} />}
        title={t.name}
        description={t.description || undefined}
        meta={
          <>
            <TestTypeBadge type={type} />
            <StatusPill status={(t.enabled ? t.status : 'paused') as MonitorStatus} />
            <span>
              {steps} step{steps === 1 ? '' : 's'} · {every(t.intervalSeconds)} · {t.locations.length || 1} location{t.locations.length === 1 ? '' : 's'}
            </span>
            {devices.map((d) => (
              <DeviceBadge key={d} device={d} />
            ))}
            {platform && isMobileTestType(type) && <Badge tone="emerald">{MOBILE_PLATFORM_LABELS[platform]}</Badge>}
            {isMobileTestType(type) && appId && <Badge tone="neutral">{appId}</Badge>}
            {mobileDevices.map((d, i) => <Badge key={i} tone="neutral">{mobileDeviceLabel(d, platform)}</Badge>)}
            {t.tags.map((tag) => (
              <Badge key={tag} tone="slate">
                {tag}
              </Badge>
            ))}
          </>
        }
        actions={
          <>
            <Button icon={<Code2 />} onClick={() => void exportOne()}>
              YAML
            </Button>
            <ButtonLink to={`/monitors/${t.id}`} icon={<BellRing />}>
              Alerting
            </ButtonLink>
            {canEdit && (
              <>
                <ButtonLink to={mobileArea ? `/mobile-tests/${t.id}/edit` : `/monitors/${t.id}/edit`} icon={<Pencil />}>
                  Edit
                </ButtonLink>
                <Button variant="primary" icon={<Play />} onClick={() => setRunning(true)}>
                  Run now
                </Button>
              </>
            )}
          </>
        }
      />

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-5">
          <SectionCard
            title="Duration by location"
            description="Scheduled runs only. Red markers are failed runs."
            actions={
              <span className="flex items-center gap-2">
                {refetching && <Spinner className="size-3.5" />}
                <SegmentedControl size="sm" value={window} onChange={setWindow} options={WINDOWS} />
              </span>
            }
          >
            <TimeseriesChart series={series} markers={markers} yMax={yMax} height={200} format={(v) => formatMs(v)} emptyLabel="No scheduled runs in this window" />
            {data.stats.locations.length > 0 && (
              <div className="-mx-4 -mb-4 mt-4 border-t border-zinc-800/70">
                <Table>
                  <THead>
                    <TH>Location</TH>
                    <TH className="text-right">Runs</TH>
                    <TH className="text-right">Uptime</TH>
                    <TH className="text-right">Avg</TH>
                    <TH className="text-right">p95</TH>
                  </THead>
                  <tbody>
                    {data.stats.locations.map((l) => (
                      <TR key={l.locationId}>
                        <TD className="text-[13px] text-zinc-200">
                          <span className="inline-flex items-center gap-1.5">
                            <MapPin className="size-3.5 text-zinc-500" />
                            {names.get(l.locationId) ?? l.locationId}
                          </span>
                        </TD>
                        <TD className="tabular text-right text-zinc-400">{l.runs}</TD>
                        <TD className={clsx('tabular text-right', l.uptime === null ? 'text-zinc-600' : l.uptime >= 0.99 ? 'text-emerald-300' : l.uptime >= 0.95 ? 'text-amber-300' : 'text-rose-300')}>
                          {l.uptime === null ? '—' : formatPct(l.uptime * 100)}
                        </TD>
                        <TD className="tabular text-right text-zinc-300">{formatMs(l.avgMs)}</TD>
                        <TD className="tabular text-right text-zinc-300">{formatMs(l.p95Ms)}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </SectionCard>

          <Results testId={t.id} names={names} />
        </div>

        <div className="space-y-5">
          <SectionCard title="Run from CI" icon={<Terminal />} description="Block deploys on this test with the Opsvorn CLI.">
            <div className="space-y-2">
              <div className="group relative rounded-md border border-zinc-800 bg-zinc-950/70 px-3 py-2 pr-8 font-mono text-[11.5px] leading-relaxed break-all text-zinc-300">
                <span className="text-zinc-500">$ </span>
                {cliCommand(data.key ?? t.id)}
                <CopyButton text={cliCommand(data.key ?? t.id)} size="xs" className="absolute top-1.5 right-1.5 opacity-0 transition-opacity group-hover:opacity-100" />
              </div>
              <p className="text-xs leading-relaxed text-zinc-500">
                Set <code className="font-mono whitespace-nowrap text-zinc-400">OPSVORN_URL</code> and <code className="font-mono whitespace-nowrap text-zinc-400">OPSVORN_API_KEY</code>. Add{' '}
                <code className="font-mono whitespace-nowrap text-zinc-400">--start-url</code> to target a preview deployment and <code className="font-mono whitespace-nowrap text-zinc-400">--junit</code> for a report. The script has no dependencies: copy it into your pipeline.
              </p>
            </div>
          </SectionCard>

          <SectionCard title="Suites" icon={<Layers />} bodyClassName="p-0" actions={<Link to="/synthetics/suites" className="text-xs text-accent-300 hover:text-accent-200">Manage</Link>}>
            {data.suites.length === 0 ? (
              <p className="px-4 py-4 text-xs text-zinc-500">Not in any suite. Suites group tests for CI by tag query or by hand.</p>
            ) : (
              <ul className="divide-y divide-zinc-800/60">
                {data.suites.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-2 px-4 py-2">
                    <Link to={`/synthetics/suites?suite=${s.id}`} className="truncate text-[13px] text-zinc-200 hover:text-accent-200">
                      {s.name}
                    </Link>
                    <Badge tone={s.rule === 'blocking' ? 'rose' : s.rule === 'non_blocking' ? 'amber' : 'neutral'}>{RULE_LABEL[s.rule]}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <SectionCard title="Alerting" icon={<BellRing />}>
            <p className="text-xs leading-relaxed text-zinc-400">
              Scheduled runs page through this test's monitor: {t.failureThreshold} consecutive failure{t.failureThreshold === 1 ? '' : 's'}
              {t.minFailingLocations > 1 ? ` from ${t.minFailingLocations} locations` : ''} open an alert with severity <strong className="font-medium text-zinc-200">{t.severity}</strong>
              {t.channelIds.length ? ` to ${t.channelIds.length} channel${t.channelIds.length === 1 ? '' : 's'}` : ''}.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <ButtonLink size="sm" to={`/monitors/${t.id}`} icon={<ExternalLink />}>
                Monitor
              </ButtonLink>
              <ButtonLink size="sm" variant="ghost" to="/channels">
                Channels
              </ButtonLink>
            </div>
          </SectionCard>
        </div>
      </div>

      {running && (
        <RunNowDialog test={{ id: t.id, name: t.name, type, locations: t.locations, devices, mobileDevices, platform }} locations={data.locations} onClose={() => setRunning(false)} />
      )}
    </div>
  );
}

const TRIGGERS: Array<{ value: '' | RunTrigger; label: string }> = [
  { value: '', label: 'All runs' },
  { value: 'schedule', label: 'Scheduled' },
  { value: 'manual', label: 'Manual' },
  { value: 'ci', label: 'CI' },
  { value: 'preview', label: 'Test runs' },
];

function Results({ testId, names }: { testId: string; names: Map<string, string> }) {
  const [trigger, setTrigger] = useState<'' | RunTrigger>('');
  const [failedOnly, setFailedOnly] = useState(false);
  const [location, setLocation] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  const before = pages[pages.length - 1];
  const results = useTestResults(testId, { trigger: trigger || undefined, status: failedOnly ? 'failed' : undefined, location: location || undefined, before });
  const navigate = useNavigate();
  const reset = () => setPages([]);

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
        <h3 className="mr-auto text-[13px] font-semibold text-zinc-100">Results</h3>
        <SegmentedControl
          size="sm"
          value={trigger}
          onChange={(v) => {
            setTrigger(v);
            reset();
          }}
          options={TRIGGERS}
        />
        <SegmentedControl
          size="sm"
          value={failedOnly ? 'failed' : 'all'}
          onChange={(v) => {
            setFailedOnly(v === 'failed');
            reset();
          }}
          options={[
            { value: 'all', label: 'Any status' },
            { value: 'failed', label: 'Failed' },
          ]}
        />
        {names.size > 1 && (
          <Select
            inputSize="sm"
            className="w-40"
            value={location}
            onChange={(e) => {
              setLocation(e.target.value);
              reset();
            }}
            placeholder="All locations"
            options={[...names.entries()].map(([value, label]) => ({ value, label }))}
          />
        )}
      </div>
      <QueryState query={results}>
        {(page) =>
          page.items.length === 0 ? (
            <EmptyState compact icon={<FlaskConical />} title={pages.length ? 'No older results' : 'No results yet'} description="Results appear here as the schedule, Run now and CI run this test." />
          ) : (
            <>
              <Table className={clsx(results.isPlaceholderData && 'opacity-60')}>
                <THead>
                  <TH>Status</TH>
                  <TH>When</TH>
                  <TH>Location</TH>
                  <TH className="max-md:hidden">Trigger</TH>
                  <TH className="text-right">Duration</TH>
                  <TH className="max-lg:hidden">Message</TH>
                </THead>
                <tbody>
                  {page.items.map((r) => (
                    <ResultRow key={r.id} r={r} names={names} onOpen={() => navigate(`/synthetics/runs/${r.id}`)} />
                  ))}
                </tbody>
              </Table>
              <div className="flex items-center justify-between border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
                <span>{pages.length ? `Page ${pages.length + 1}` : 'Newest first'}</span>
                <span className="flex gap-1">
                  {pages.length > 0 && (
                    <Button size="xs" variant="ghost" onClick={() => setPages(pages.slice(0, -1))}>
                      Newer
                    </Button>
                  )}
                  {page.next && (
                    <Button size="xs" variant="ghost" onClick={() => setPages([...pages, page.next!])}>
                      Older
                    </Button>
                  )}
                </span>
              </div>
            </>
          )
        }
      </QueryState>
    </Card>
  );
}

function ResultRow({ r, names, onOpen }: { r: SyntheticRunSummary; names: Map<string, string>; onOpen: () => void }) {
  return (
    <TR onClick={onOpen}>
      <TD className="whitespace-nowrap">
        <RunStatusBadge status={r.status} flaky={r.flaky} blocking={r.blocking} />
      </TD>
      <TD className="text-xs whitespace-nowrap text-zinc-300">
        <span title={formatDateTime(r.createdAt, { second: '2-digit', year: 'numeric' })}>
          <RelativeTime value={r.createdAt} />
        </span>
      </TD>
      <TD className="text-xs whitespace-nowrap text-zinc-300">
        {shortLocation(r.locationName ?? names.get(r.locationId) ?? r.locationId)}
        {r.device && <span className="ml-1.5 text-zinc-500">· {isMobileTestType(r.testType) ? r.device : deviceLabel(r.device).replace(/\s*\(.*\)$/, '')}</span>}
      </TD>
      <TD className="max-md:hidden">
        <TriggerBadge trigger={r.trigger} />
      </TD>
      <TD className="tabular text-right text-zinc-300">{formatMs(r.durationMs)}</TD>
      <TD className="max-w-md truncate text-xs text-zinc-500 max-lg:hidden" title={r.message}>
        {r.message}
      </TD>
    </TR>
  );
}

