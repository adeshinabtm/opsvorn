import { Download, FileStack, Flame } from 'lucide-react';
import { useMemo } from 'react';
import { useNavigate } from 'react-router';
import { serviceLabel } from '@shared/apm';
import type { ProfileUpload } from '@shared/profiling';
import { EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { Select } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, Card, CardHeader } from '../../components/ui';
import { formatBytes, formatDateTime, formatNumber, formatTime, relativeTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { downloadUrls, useProfiledServices, useProfileList } from './api';
import { formatValue } from './model';
import { ProfilingHeader, RuntimeBadge, runtimeLabel, SetupGuide, sortTypes, typeLabel, useUrlState, withValue } from './parts';

const SOURCES: Record<string, string> = { datadog: 'Datadog', pyroscope: 'Pyroscope', pprof: 'pprof', opsvorn: 'Opsvorn', self: 'Self-profile' };

/** Explorer URL showing just this upload, with a window around it. */
export function uploadExplorerUrl(u: ProfileUpload, type?: string) {
  const types = sortTypes(u.profiles);
  const t = type && u.profiles.some((p) => p.type === type) ? type : (types[0]?.type ?? 'cpu');
  const qs = new URLSearchParams({
    service: u.service,
    type: t,
    upload: u.uploadId,
    from: String(Math.round(u.start - 60_000)),
    to: String(Math.round(u.start + Math.max(u.durationMs, 60_000) + 60_000)),
  });
  return `/profiling?${qs.toString()}`;
}

function formatSeconds(ms: number) {
  if (!(ms > 0)) return '—';
  const s = ms / 1000;
  return s >= 90 ? `${(s / 60).toFixed(1)} min` : `${s >= 10 ? Math.round(s) : s.toFixed(1)} s`;
}

export default function ProfileList() {
  useDocumentTitle('Profiles');
  const range = useTimeRange('1h');
  const navigate = useNavigate();
  const { get, set } = useUrlState();
  const services = useProfiledServices(range);
  const list = services.data?.services ?? [];
  const service = get('service');
  const type = get('type');
  const env = get('env');
  const version = get('version');
  const host = get('host');
  const svc = list.find((s) => s.service === service);

  const q = useProfileList({ from: range.from, to: range.to, service: service || undefined, type: type || undefined, env: env || undefined, version: version || undefined, host: host || undefined, limit: 50 });
  const uploads = useMemo(() => q.data?.pages.flatMap((p) => p.uploads) ?? [], [q.data]);

  const pick = (values: string[], v: string) => withValue([...new Set(values)].sort(), v).map((x) => ({ value: x, label: serviceLabel(x) }));
  const allTypes = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of svc ? [svc] : list) for (const t of s.types) m.set(t.type, t.unit);
    return sortTypes([...m.entries()].map(([t, unit]) => ({ type: t, unit })));
  }, [svc, list]);

  const header = <ProfilingHeader tab="profiles" actions={<TimeRangePicker value={range} />} />;
  if (services.isLoading) return (
    <>
      {header}
      <LoadingState />
    </>
  );
  if (!list.length && !service && !services.error) return (
    <>
      {header}
      <SetupGuide />
    </>
  );

  return (
    <>
      {header}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select
          inputSize="sm"
          aria-label="Service"
          className="w-full sm:w-52"
          value={service}
          onChange={(e) => set({ service: e.target.value, version: null, host: null }, true)}
          placeholder="All services"
          options={pick(
            list.map((s) => s.service),
            service,
          )}
        />
        <Select
          inputSize="sm"
          aria-label="Profile type"
          className="w-[calc(50%-4px)] sm:w-44"
          value={type}
          onChange={(e) => set({ type: e.target.value })}
          placeholder="All types"
          options={withValue(
            allTypes.map((t) => t.type),
            type,
          ).map((t) => ({ value: t, label: typeLabel(t, allTypes.find((x) => x.type === t)?.unit) }))}
        />
        <Select inputSize="sm" aria-label="Environment" className="w-[calc(50%-4px)] sm:w-36" value={env} onChange={(e) => set({ env: e.target.value })} placeholder="All envs" options={pick((svc ? [svc] : list).flatMap((s) => s.envs), env)} />
        <Select
          inputSize="sm"
          aria-label="Version"
          className="w-[calc(50%-4px)] sm:w-40"
          value={version}
          onChange={(e) => set({ version: e.target.value })}
          placeholder="All versions"
          options={pick((svc ? [svc] : list).flatMap((s) => s.versions.map((v) => v.version)), version)}
        />
        <Select inputSize="sm" aria-label="Host" className="w-[calc(50%-4px)] sm:w-44" value={host} onChange={(e) => set({ host: e.target.value })} placeholder="All hosts" options={pick((svc ? [svc] : list).flatMap((s) => s.hosts), host)} />
      </div>

      <Card>
        <CardHeader
          icon={<FileStack />}
          title="Uploads"
          description={q.data ? `${formatNumber(uploads.length)}${q.hasNextPage ? '+' : ''} uploads · newest first · open one to see its flame graph` : 'Each upload holds one or more profile types from one process'}
        />
        {q.isLoading ? (
          <LoadingState />
        ) : q.error && !q.data ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : !uploads.length ? (
          <EmptyState compact icon={<Flame />} title="No profiles in this range" description="Widen the time range or remove a filter." />
        ) : (
          <>
            <Table>
              <THead>
                <TH>Time</TH>
                <TH>Service</TH>
                <TH>Profiles</TH>
                <TH className="hidden md:table-cell">Env · version</TH>
                <TH className="hidden lg:table-cell">Host</TH>
                <TH className="hidden xl:table-cell">Source</TH>
                <TH className="hidden text-right sm:table-cell">Duration</TH>
                <TH className="hidden text-right lg:table-cell">Size</TH>
                <TH className="w-10">
                  <span className="sr-only">Download</span>
                </TH>
              </THead>
              <tbody>
                {uploads.map((u) => (
                  <TR key={u.uploadId} onClick={() => navigate(uploadExplorerUrl(u, type))}>
                    <TD className="whitespace-nowrap" title={formatDateTime(u.start, { second: '2-digit' })}>
                      <div className="tabular text-xs text-zinc-200">
                        <span className="hidden sm:inline">{formatDateTime(u.start, { second: '2-digit' })}</span>
                        <span className="sm:hidden">{formatTime(u.start)}</span>
                      </div>
                      <div className="text-[11px] text-zinc-500">{relativeTime(u.start)}</div>
                    </TD>
                    <TD>
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-medium text-zinc-100">{serviceLabel(u.service)}</span>
                        <span className="hidden sm:inline-flex">
                          <RuntimeBadge runtime={u.runtime} />
                        </span>
                      </div>
                    </TD>
                    <TD>
                      <div className="flex max-w-md flex-wrap gap-1">
                        {sortTypes(u.profiles).map((p) => (
                          <span key={p.id} title={`${pluralize(p.stacks, 'stack')} · ${pluralize(p.samples, 'sample')}`}>
                            <Badge tone={p.type === type ? 'accent' : 'neutral'}>
                              {typeLabel(p.type, p.unit)} <span className="tabular text-zinc-500">{formatValue(p.total, p.unit)}</span>
                            </Badge>
                          </span>
                        ))}
                      </div>
                    </TD>
                    <TD className="hidden whitespace-nowrap md:table-cell">
                      <div className="text-xs text-zinc-300">{u.env || '—'}</div>
                      <div className="font-mono text-[11px] text-zinc-500">{u.version || '—'}</div>
                    </TD>
                    <TD className="hidden max-w-48 truncate font-mono text-xs text-zinc-400 lg:table-cell" title={u.host}>
                      {u.host || '—'}
                    </TD>
                    <TD className="hidden text-xs text-zinc-400 xl:table-cell">
                      {SOURCES[u.source] ?? u.source}
                      {u.runtime && <span className="text-zinc-600"> · {runtimeLabel(u.runtime)}</span>}
                    </TD>
                    <TD className="tabular hidden text-right text-xs whitespace-nowrap text-zinc-400 sm:table-cell">{formatSeconds(u.durationMs)}</TD>
                    <TD className="tabular hidden text-right text-xs whitespace-nowrap text-zinc-400 lg:table-cell">{u.sizeBytes > 0 ? formatBytes(u.sizeBytes) : '—'}</TD>
                    <TD>
                      <a
                        href={downloadUrls.upload(u.uploadId)}
                        download
                        onClick={(e) => e.stopPropagation()}
                        aria-label="Download as pprof"
                        title="Download as pprof"
                        className="focus-ring flex rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        <Download className="size-3.5" />
                      </a>
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
            {q.hasNextPage && (
              <div className="border-t border-zinc-800/70 px-4 py-2.5 text-center">
                <Button size="sm" variant="ghost" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                  Load older uploads
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
    </>
  );
}
