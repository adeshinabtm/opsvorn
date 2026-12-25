import { ArrowRight, Braces, Router, Settings2, Siren, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import type { NetworkTrap, TrapListResponse, TrapSeverity } from '@shared/network';
import { TRAP_SEVERITIES } from '@shared/network';
import { CopyButton, DescriptionList, EmptyState, ErrorState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, ButtonLink } from '../../components/ui';
import { useHosted } from '../../lib/auth';
import { formatDateTime, formatDuration, formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useCollectors, useDevices, useTraps } from './api';
import { devicePath, FilterChip, NetworkNav, ShareBar, TRAP_SEVERITY_META, TrapSeverityBadge } from './parts';

/** Display order: worst first, then recoveries. */
const SEVERITY_ORDER: TrapSeverity[] = ['critical', 'warning', 'ok', 'info'];

export default function TrapsPage() {
  useDocumentTitle('SNMP traps');
  const range = useTimeRange('1d');
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const severity = useMemo(
    () =>
      (params.get('severity') ?? '')
        .split(',')
        .filter((s): s is TrapSeverity => (TRAP_SEVERITIES as string[]).includes(s)),
    [params],
  );
  const deviceId = params.get('deviceId') ?? undefined;
  const sourceIp = params.get('sourceIp') ?? undefined;
  const [q, setQ] = useState(params.get('q') ?? '');
  const debouncedQ = useDebounced(q.trim(), 300);
  const trapParam = params.get('trap');

  const set = (patch: Record<string, string | null | undefined>, replace = true) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      { replace },
    );

  useEffect(() => {
    if ((params.get('q') ?? '') !== debouncedQ) set({ q: debouncedQ || null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedQ]);

  const traps = useTraps(range, { severity, deviceId, sourceIp, q: debouncedQ || undefined, limit: 300 });
  const devices = useDevices('', []);
  const device = deviceId ? devices.data?.find((d) => d.id === deviceId) : undefined;
  const data = traps.data;
  const filtered = severity.length > 0 || Boolean(deviceId || sourceIp || debouncedQ);

  const toggleSeverity = (s: TrapSeverity) => {
    const next = severity.includes(s) ? severity.filter((x) => x !== s) : [...severity, s];
    set({ severity: next.length && next.length < TRAP_SEVERITIES.length ? SEVERITY_ORDER.filter((x) => next.includes(x)).join(',') : null });
  };

  const stateTrap = (location.state as { trap?: NetworkTrap } | null)?.trap;
  const openTrap = trapParam ? (data?.traps.find((t) => String(t.id) === trapParam) ?? (stateTrap && String(stateTrap.id) === trapParam ? stateTrap : null)) : null;

  return (
    <>
      <PageHeader
        icon={<Siren />}
        title="SNMP traps"
        description="Traps and informs your devices send, matched to the device that sent them and mapped to a severity."
        actions={
          <>
            <TimeRangePicker value={range} />
            <ButtonLink to="/network/settings#traps" size="sm" variant="ghost" icon={<Settings2 />}>
              Trap settings
            </ButtonLink>
          </>
        }
      />
      <NetworkNav />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <FilterChip active={severity.length === 0} onClick={() => set({ severity: null })} label="All" count={data ? sum(data.bySeverity) : undefined} />
        {SEVERITY_ORDER.map((s) => (
          <FilterChip
            key={s}
            active={severity.includes(s)}
            onClick={() => toggleSeverity(s)}
            dot={TRAP_SEVERITY_META[s].dot}
            label={TRAP_SEVERITY_META[s].label}
            count={data?.bySeverity[s]}
          />
        ))}
        <div className="mx-1 h-5 w-px bg-zinc-800" />
        <Select
          inputSize="sm"
          aria-label="Device"
          className="w-48"
          value={deviceId ?? ''}
          onChange={(e) => set({ deviceId: e.target.value || null, trap: null })}
          options={[
            { value: '', label: 'All devices' },
            ...(deviceId && !device ? [{ value: deviceId, label: 'Selected device' }] : []),
            ...(devices.data ?? []).map((d) => ({ value: d.id, label: d.name })),
          ]}
        />
        {sourceIp && (
          <button
            type="button"
            onClick={() => set({ sourceIp: null })}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-accent-500/40 bg-accent-500/10 px-2.5 text-xs text-accent-200 hover:bg-accent-500/20"
          >
            Source <span className="font-mono">{sourceIp}</span>
            <X className="size-3" />
          </button>
        )}
        <SearchInput value={q} onChange={setQ} placeholder="Search name, OID, source, summary…" className="ml-auto sm:w-72" />
      </div>

      {traps.error && !data ? (
        <ErrorState error={traps.error} onRetry={() => void traps.refetch()} />
      ) : (
        <>
          <div className="mb-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
            <SectionCard title="Traps over time" icon={<Siren />} bodyClassName="px-2 pb-2 pt-1">
              <TrapHistogram data={data} loading={traps.isLoading} from={range.from} to={range.to} onZoom={range.setAbsolute} />
            </SectionCard>
            <SectionCard title="Most frequent" bodyClassName="p-0">
              <TopNames data={data} active={debouncedQ} onPick={(name) => setQ(name === debouncedQ ? '' : name)} />
            </SectionCard>
          </div>

          <SectionCard
            title={data ? `${formatNumber(data.total)} trap${data.total === 1 ? '' : 's'}` : 'Traps'}
            description={data && data.total > data.traps.length ? `Showing the latest ${data.traps.length}` : undefined}
            bodyClassName="p-0"
          >
            {!data ? (
              <div className="h-40" />
            ) : data.traps.length === 0 ? (
              filtered ? (
                <EmptyState
                  compact
                  icon={<Siren />}
                  title="No traps match these filters"
                  action={
                    <Button size="sm" onClick={() => (setQ(''), set({ severity: null, deviceId: null, sourceIp: null, q: null }))}>
                      Clear filters
                    </Button>
                  }
                />
              ) : (
                <NoTraps />
              )
            ) : (
              <Table>
                <THead>
                  <TH className="w-28">Received</TH>
                  <TH className="w-24">Severity</TH>
                  <TH>Trap</TH>
                  <TH>Source</TH>
                  <TH>Summary</TH>
                </THead>
                <tbody>
                  {data.traps.map((t) => (
                    <TR key={t.id} onClick={() => set({ trap: String(t.id) }, false)} selected={trapParam === String(t.id)}>
                      <TD className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(t.receivedAt)}>
                        <RelativeTime value={t.receivedAt} />
                      </TD>
                      <TD>
                        <TrapSeverityBadge severity={t.severity} />
                      </TD>
                      <TD>
                        <div className="text-[13px] font-medium text-zinc-100">{t.trapName}</div>
                        <div className="font-mono text-[11px] text-zinc-500">{t.trapOid}</div>
                      </TD>
                      <TD>
                        <SourceCell trap={t} />
                      </TD>
                      <TD className="max-w-[28rem]">
                        <div className="truncate text-xs text-zinc-300" title={t.summary}>
                          {t.summary || <span className="text-zinc-600">—</span>}
                        </div>
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </SectionCard>
        </>
      )}

      <TrapDrawer
        trap={openTrap}
        missing={Boolean(trapParam) && !openTrap && Boolean(data)}
        onClose={() => set({ trap: null })}
        onSource={(ip) => set({ sourceIp: ip, deviceId: null, trap: null })}
      />
    </>
  );
}

function sum(r: Record<string, number>): number {
  return Object.values(r).reduce((a, b) => a + b, 0);
}

function TrapHistogram({
  data,
  loading,
  from,
  to,
  onZoom,
}: {
  data: TrapListResponse | undefined;
  loading: boolean;
  from: number;
  to: number;
  onZoom: (from: number, to: number) => void;
}) {
  const series = useMemo(() => {
    if (!data) return [];
    return SEVERITY_ORDER.filter((s) => data.histogram.some((b) => b[s] > 0)).map((s) => ({
      key: s,
      label: TRAP_SEVERITY_META[s].label,
      color: TRAP_SEVERITY_META[s].color,
      points: data.histogram.map((b) => [b.t, b[s]] as [number, number | null]),
    }));
  }, [data]);
  return (
    <TimeseriesChart
      series={series}
      type="bars"
      stacked
      height={272}
      from={from}
      to={to}
      format={(v) => formatNumber(Math.round(v))}
      onZoom={onZoom}
      loading={loading}
      emptyLabel="No traps in this time range"
    />
  );
}

function TopNames({ data, active, onPick }: { data: TrapListResponse | undefined; active: string; onPick: (name: string) => void }) {
  if (!data) return <div className="h-40" />;
  if (data.topNames.length === 0) return <p className="px-4 py-6 text-center text-xs text-zinc-500">Nothing yet</p>;
  const max = data.topNames[0]!.count;
  return (
    <ul className="py-1">
      {data.topNames.map((n) => (
        <li key={n.name}>
          <button
            type="button"
            onClick={() => onPick(n.name)}
            className="block w-full cursor-pointer px-4 py-1.5 text-left transition-colors hover:bg-zinc-800/40"
            title={active === n.name ? 'Clear this search' : `Show only ${n.name}`}
          >
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className={active === n.name ? 'truncate font-medium text-accent-200' : 'truncate text-zinc-200'}>{n.name}</span>
              <span className="tabular shrink-0 text-zinc-500">{formatNumber(n.count)}</span>
            </div>
            <ShareBar value={n.count / max} className="mt-1" />
          </button>
        </li>
      ))}
    </ul>
  );
}

function SourceCell({ trap: t }: { trap: NetworkTrap }) {
  if (t.deviceId) {
    return (
      <Link to={devicePath(t.deviceId)} onClick={(e) => e.stopPropagation()} className="group inline-flex min-w-0 flex-col">
        <span className="inline-flex items-center gap-1.5 text-[13px] text-zinc-100 group-hover:text-accent-200">
          <Router className="size-3.5 text-zinc-500" />
          {t.sourceName ?? t.sourceIp}
        </span>
        <span className="font-mono text-[11px] text-zinc-500">{t.sourceIp}</span>
      </Link>
    );
  }
  return (
    <div className="min-w-0">
      <div className="text-[13px] text-zinc-300">{t.sourceName ?? <span className="font-mono">{t.sourceIp}</span>}</div>
      {t.sourceName ? <div className="font-mono text-[11px] text-zinc-500">{t.sourceIp}</div> : <div className="text-[11px] text-zinc-600">Not a monitored device</div>}
    </div>
  );
}

function NoTraps() {
  const hosted = useHosted();
  const collectors = useCollectors();
  const c = collectors.data?.find((x) => x.kind === 'traps');
  const port = c?.boundPort ?? c?.port;
  return (
    <EmptyState
      icon={<Siren />}
      title="No traps in this time range"
      description={
        hosted ? (
          'Install the Opsvorn Agent on a machine your devices can reach and make it their trap destination. Opsvorn accepts SNMP v1 and v2c traps.'
        ) : c && !c.enabled ? (
          'The trap receiver is turned off. Turn it on in the network settings, then point your devices at it.'
        ) : (
          <>
            Point your devices&apos; trap destination at this server on UDP port <span className="font-mono text-zinc-200">{port ?? '…'}</span>. Opsvorn accepts SNMP v1 and v2c traps
            and acknowledges informs.
          </>
        )
      }
      action={
        <ButtonLink to={hosted ? '/network/settings#collectors' : '/network/settings#traps'} size="sm" icon={<Settings2 />}>
          {hosted ? 'Set up traps' : 'Trap settings'}
        </ButtonLink>
      }
    />
  );
}

function TrapDrawer({ trap: t, missing, onClose, onSource }: { trap: NetworkTrap | null; missing: boolean; onClose: () => void; onSource: (ip: string) => void }) {
  if (!t) {
    if (!missing) return null;
    return (
      <Drawer open onClose={onClose} title="Trap">
        <EmptyState compact icon={<Siren />} title="Trap not in this view" description="It is outside the selected time range or filters, or it has aged out." />
      </Drawer>
    );
  }
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          <TrapSeverityBadge severity={t.severity} />
          {t.trapName}
        </span>
      }
      description={`${t.sourceName ?? t.sourceIp} · ${formatDateTime(t.receivedAt)}`}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button size="sm" variant="ghost" onClick={() => onSource(t.sourceIp)}>
            All traps from {t.sourceIp}
          </Button>
          {t.deviceId && (
            <ButtonLink to={devicePath(t.deviceId)} size="sm" icon={<ArrowRight />}>
              Open device
            </ButtonLink>
          )}
        </div>
      }
    >
      <div className="space-y-5">
        {t.summary && <p className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2.5 text-[13px] text-zinc-200">{t.summary}</p>}
        <DescriptionList
          items={[
            ['Received', <span title={t.receivedAt}>{formatDateTime(t.receivedAt)}</span>],
            [
              'Source',
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {t.deviceId ? (
                  <Link to={devicePath(t.deviceId)} className="text-accent-300 hover:text-accent-200">
                    {t.sourceName ?? t.sourceIp}
                  </Link>
                ) : (
                  t.sourceName
                )}
                <span className="font-mono text-xs text-zinc-400">{t.sourceIp}</span>
              </span>,
            ],
            [
              'Trap OID',
              <span className="inline-flex items-center gap-1.5 font-mono text-xs">
                {t.trapOid}
                <CopyButton text={t.trapOid} size="xs" />
              </span>,
            ],
            ['Version', t.version === 'inform' ? 'v2c inform' : `v${t.version} trap`],
            t.uptimeSeconds !== null && ['Agent uptime', formatDuration(t.uptimeSeconds)],
          ]}
        />
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-100">
              <Braces className="size-3.5 text-zinc-500" /> Variable bindings
              <span className="font-normal text-zinc-500">{t.varbinds.length}</span>
            </h3>
            <CopyButton text={JSON.stringify(t.varbinds, null, 2)} label="Copy JSON" size="xs" />
          </div>
          {t.varbinds.length === 0 ? (
            <p className="text-xs text-zinc-500">The trap carried no variable bindings.</p>
          ) : (
            <div className="overflow-hidden rounded-lg border border-zinc-800">
              <Table>
                <THead>
                  <TH>Name</TH>
                  <TH className="w-24">Type</TH>
                  <TH>Value</TH>
                </THead>
                <tbody>
                  {t.varbinds.map((v, i) => (
                    <TR key={`${v.oid}-${i}`}>
                      <TD className="align-top">
                        <div className="text-xs text-zinc-200">{v.name ?? <span className="font-mono">{v.oid}</span>}</div>
                        {v.name && <div className="font-mono text-[10px] break-all text-zinc-600">{v.oid}</div>}
                      </TD>
                      <TD className="align-top text-[11px] text-zinc-500">{v.type}</TD>
                      <TD className="align-top font-mono text-xs break-all text-zinc-200">{v.value === null ? <span className="text-zinc-600">null</span> : String(v.value)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
        </div>
      </div>
    </Drawer>
  );
}
