// Archives & forwarding tab: where processed events go besides Opsvorn's own storage.
import { SECRET_MASK } from '@shared/intake';
import {
  DATADOG_SITES,
  DEFAULT_BATCHING,
  DESTINATION_INFO,
  DESTINATION_TYPES,
  type ArchiveFileInfo,
  type DestinationInfo,
  type DestinationKind,
  type DestinationTestResult,
  type DestinationType,
  type PipelineSignal,
} from '@shared/pipelines';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  CircleCheck,
  CircleX,
  Cloud,
  Dog,
  FlaskConical,
  Globe,
  HardDrive,
  type LucideIcon,
  MoreHorizontal,
  Network,
  Pencil,
  Plus,
  ScrollText,
  Search,
  Send,
  Trash2,
  Webhook,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, NumberInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Drawer, Menu, Modal, type MenuItem } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan, useHosted } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime, formatInterval, formatMs, formatNumber, formatTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { KEYS, pipelinesApi, useArchiveFiles, useDestinations, useRecentCounts, type DestinationInput } from './api';
import { DestinationStatusBadge, Num, PipelinesHeader, QueryInput, queryProblem, QueryText, SignalBadge, Switch, useTabHref } from './common';

export const DESTINATION_ICONS: Record<DestinationType, LucideIcon> = {
  local: HardDrive,
  s3: Cloud,
  http: Globe,
  splunk_hec: Webhook,
  elasticsearch: Search,
  datadog: Dog,
  syslog: ScrollText,
  otlp: Network,
};

type Config = Record<string, unknown>;

const str = (c: Config, k: string, d = '') => (typeof c[k] === 'string' ? (c[k] as string) : d);
const num = (c: Config, k: string, d: number) => (typeof c[k] === 'number' ? (c[k] as number) : d);
const bool = (c: Config, k: string, d: boolean) => (typeof c[k] === 'boolean' ? (c[k] as boolean) : d);
const sub = (c: Config, k: string): Config => (c[k] && typeof c[k] === 'object' && !Array.isArray(c[k]) ? (c[k] as Config) : {});

/** Where a destination sends to, in one line. */
export function destinationTarget(d: Pick<DestinationInfo, 'type' | 'config' | 'archive'>): string {
  const c = d.config;
  switch (d.type) {
    case 'local':
    case 's3':
      return d.archive?.location ?? (d.type === 's3' ? `s3://${str(c, 'bucket')}` : str(c, 'directory'));
    case 'http':
    case 'splunk_hec':
      return str(c, 'url');
    case 'elasticsearch':
      return `${str(c, 'url')} · ${str(c, 'index', 'opsvorn-%Y.%m.%d')}`;
    case 'datadog':
      return str(c, 'url') || str(c, 'site', 'datadoghq.com');
    case 'syslog':
      return `${str(c, 'protocol', 'tcp')}://${str(c, 'host')}:${num(c, 'port', 514)}`;
    case 'otlp':
      return str(c, 'endpoint');
  }
}

/** The test endpoint supplies its own name when it is blank; all other form errors still block it. */
export function destinationTestBlocked(problems: Record<string, string | null>): boolean {
  return Object.entries(problems).some(([key, message]) => key !== 'name' && Boolean(message));
}

const isFailing = (d: DestinationInfo) =>
  d.status === 'failed' || (!!d.stats.lastErrorAt && (!d.stats.lastSuccessAt || Date.parse(d.stats.lastErrorAt) > Date.parse(d.stats.lastSuccessAt)));

export function DestinationsTab() {
  const hosted = useHosted();
  useDocumentTitle('Archives & forwarding · Data pipelines');
  const admin = useCan('admin');
  const destinations = useDestinations();
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState<{ destination: DestinationInfo | null; kind?: DestinationKind } | null>(null);
  const selectedId = params.get('destination');
  const selected = destinations.data?.find((d) => d.id === selectedId) ?? null;
  const select = (id: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (id) next.set('destination', id);
        else next.delete('destination');
        return next;
      },
      { replace: true },
    );

  const sorted = [...(destinations.data ?? [])].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  const archives = sorted.filter((d) => d.kind === 'archive');
  const forwarders = sorted.filter((d) => d.kind === 'forwarder');

  return (
    <>
      <PipelinesHeader
        tab="destinations"
        actions={
          admin && (
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing({ destination: null })}>
              New destination
            </Button>
          )
        }
      />
      <p className="mb-4 max-w-4xl text-[13px] leading-relaxed text-zinc-400">
        Destinations receive events after the sensitive data scanner and the pipelines have run. <span className="text-zinc-200">Archives</span> keep compressed copies of
        your logs in storage you own, so you can index less and rehydrate what you need later. <span className="text-zinc-200">Forwarders</span> stream copies to other tools.
        With “include dropped”, a destination also gets the events pipelines and quotas dropped — archive everything, index only what you search.
      </p>
      {destinations.isLoading ? (
        <Card>
          <LoadingState label="Loading destinations…" />
        </Card>
      ) : destinations.error ? (
        <Card>
          <ErrorState error={destinations.error} onRetry={() => void destinations.refetch()} />
        </Card>
      ) : (
        <div className="space-y-4">
          <SectionCard
            title="Archives"
            icon={<Archive />}
            description={`gzip NDJSON files partitioned by date and hour, in ${hosted ? 'your own S3-compatible bucket' : 'local or S3-compatible storage'}.`}
            actions={
              admin &&
              archives.length > 0 && (
                <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => setEditing({ destination: null, kind: 'archive' })}>
                  Add archive
                </Button>
              )
            }
            bodyClassName="p-0"
          >
            {archives.length ? (
              <ArchiveTable archives={archives} admin={admin} selectedId={selectedId} onSelect={select} onEdit={(d) => setEditing({ destination: d })} />
            ) : (
              <EmptyState
                compact
                icon={<Archive />}
                title="No archives"
                description="Archive logs before they are dropped or expire, then rehydrate a time range when an investigation needs it."
                action={
                  admin && (
                    <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing({ destination: null, kind: 'archive' })}>
                      Add archive
                    </Button>
                  )
                }
              />
            )}
          </SectionCard>
          <SectionCard
            title="Forwarders"
            icon={<Send />}
            description="Batched, retried delivery to an OpenTelemetry collector, HTTP or syslog; compatible destinations are also available."
            actions={
              admin &&
              forwarders.length > 0 && (
                <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => setEditing({ destination: null, kind: 'forwarder' })}>
                  Add forwarder
                </Button>
              )
            }
            bodyClassName="p-0"
          >
            {forwarders.length ? (
              <ForwarderTable forwarders={forwarders} admin={admin} selectedId={selectedId} onSelect={select} onEdit={(d) => setEditing({ destination: d })} />
            ) : (
              <EmptyState
                compact
                icon={<Send />}
                title="No forwarders"
                description="Send a filtered copy of your logs or spans to a SIEM, a data lake or another observability tool."
                action={
                  admin && (
                    <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing({ destination: null, kind: 'forwarder' })}>
                      Add forwarder
                    </Button>
                  )
                }
              />
            )}
          </SectionCard>
        </div>
      )}
      {selected && <DestinationDrawer destination={selected} admin={admin} onClose={() => select(null)} onEdit={() => setEditing({ destination: selected })} />}
      {selectedId && destinations.data && !selected && <MissingDestination onClose={() => select(null)} />}
      {editing && (
        <DestinationModal
          destination={editing.destination}
          kind={editing.kind}
          onClose={() => setEditing(null)}
          onSaved={(d) => {
            if (!editing.destination) select(d.id);
          }}
        />
      )}
    </>
  );
}

function MissingDestination({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    toast.error('That destination no longer exists');
    onClose();
  }, [onClose]);
  return null;
}

function useDestinationActions() {
  const qc = useQueryClient();
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => pipelinesApi.updateDestination(id, { enabled }),
    onMutate: async ({ id, enabled }) => {
      await qc.cancelQueries({ queryKey: KEYS.destinations, exact: true });
      const before = qc.getQueryData<DestinationInfo[]>(KEYS.destinations);
      qc.setQueryData<DestinationInfo[]>(KEYS.destinations, (old) => old?.map((d) => (d.id === id ? { ...d, enabled } : d)));
      return { before };
    },
    onError: (err, _v, c) => {
      if (c?.before) qc.setQueryData(KEYS.destinations, c.before);
      toast.error(errorMessage(err));
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: KEYS.destinations, exact: true }),
  });
  const test = useMutation({
    mutationFn: (d: DestinationInfo) => pipelinesApi.testSaved(d.id),
    onSuccess: (r, d) => {
      if (r.ok) toast.success(`${d.name}: ${r.message}`);
      else toast.error(`${d.name}: ${r.message}`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: (d: DestinationInfo) => pipelinesApi.deleteDestination(d.id),
    onSuccess: (_r, d) => {
      qc.setQueryData<DestinationInfo[]>(KEYS.destinations, (old) => old?.filter((x) => x.id !== d.id));
      void qc.invalidateQueries({ queryKey: KEYS.destinations, exact: true });
      toast.success(`Deleted “${d.name}”`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const askDelete = async (d: DestinationInfo) => {
    const ok = await confirmDialog({
      title: `Delete “${d.name}”?`,
      message:
        d.kind === 'archive'
          ? 'Files already written stay in storage, but Opsvorn forgets their index, so they can no longer be rehydrated. Logs already rehydrated stay until they expire.'
          : 'Events stop being forwarded right away; anything still queued is discarded.',
      confirmLabel: d.kind === 'archive' ? 'Delete archive' : 'Delete forwarder',
      danger: true,
    });
    if (ok) remove.mutate(d);
    return ok;
  };
  return { toggle, test, askDelete };
}

function rowMenu(d: DestinationInfo, actions: ReturnType<typeof useDestinationActions>, onEdit: () => void): MenuItem[] {
  return [
    { label: 'Edit', icon: <Pencil />, onClick: onEdit },
    { label: 'Test connection', icon: <FlaskConical />, onClick: () => actions.test.mutate(d) },
    ...(d.kind === 'archive' ? [{ label: 'Rehydrate…', icon: <ArchiveRestore />, href: `/pipelines?tab=rehydration&archive=${d.id}` } satisfies MenuItem] : []),
    'divider',
    { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void actions.askDelete(d) },
  ];
}

function NameCell({ d }: { d: DestinationInfo }) {
  const Icon = DESTINATION_ICONS[d.type];
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <div className="flex size-7 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-400">
        <Icon className="size-3.5" />
      </div>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-zinc-100">{d.name}</span>
          {!d.enabled && <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400 uppercase">Off</span>}
        </div>
        <div className="truncate text-xs text-zinc-500" title={destinationTarget(d)}>
          {DESTINATION_INFO[d.type].label} · <span className="font-mono text-[11px]">{destinationTarget(d)}</span>
        </div>
      </div>
    </div>
  );
}

function ScopeCell({ d }: { d: DestinationInfo }) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex items-center gap-1.5">
        <SignalBadge signal={d.signal} />
        {d.includeDropped && (
          <Badge tone="violet" title="Also receives events that pipelines and quotas dropped">
            + dropped
          </Badge>
        )}
      </div>
      <div className="flex min-w-0 text-xs text-zinc-500">
        <QueryText query={d.query} signal={d.signal} />
      </div>
    </div>
  );
}

function LastActivity({ d }: { d: DestinationInfo }) {
  if (isFailing(d) && d.stats.lastErrorAt) {
    return (
      <div className="max-w-[16rem] text-xs">
        <div className="text-rose-300">
          Error <RelativeTime value={d.stats.lastErrorAt} />
        </div>
        <div className="truncate text-zinc-500" title={d.stats.lastError ?? undefined}>
          {d.stats.lastError}
        </div>
      </div>
    );
  }
  if (d.stats.lastSuccessAt) {
    return (
      <span className="text-xs text-zinc-400">
        <RelativeTime value={d.stats.lastSuccessAt} />
      </span>
    );
  }
  return <span className="text-xs text-zinc-600">Nothing yet</span>;
}

function RowActions({ d, admin, onEdit }: { d: DestinationInfo; admin: boolean; onEdit: () => void }) {
  const actions = useDestinationActions();
  return (
    <div className="flex items-center justify-end gap-1">
      <Switch checked={d.enabled} onChange={(enabled) => actions.toggle.mutate({ id: d.id, enabled })} disabled={!admin} label={`${d.enabled ? 'Disable' : 'Enable'} ${d.name}`} size="sm" />
      {admin && (
        <Menu
          width="w-44"
          items={rowMenu(d, actions, onEdit)}
          trigger={({ toggle }) => (
            <IconButton label={`Actions for ${d.name}`} size="sm" onClick={toggle}>
              <MoreHorizontal />
            </IconButton>
          )}
        />
      )}
    </div>
  );
}

interface TableProps {
  admin: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onEdit: (d: DestinationInfo) => void;
}

/** Sizes from settings, in the units they were likely set in: 1,000,000 is "1 MB", 262,144 "256 KB". */
function settingBytes(n: number): string {
  for (const [unit, base] of [['GB', 1e9], ['MB', 1e6], ['KB', 1e3]] as const) if (n >= base && n % base === 0) return `${n / base} ${unit}`;
  return formatBytes(n);
}

/** "Dec 14, 08:20 AM" over "to 10:20 AM" (the end without its date when it is the same day). */
function Covers({ oldest, newest }: { oldest: string; newest: string | null }) {
  const same = newest !== null && new Date(oldest).toDateString() === new Date(newest).toDateString();
  return (
    <div className="text-xs whitespace-nowrap">
      <div className="text-zinc-300">{formatDateTime(oldest)}</div>
      {newest && <div className="text-zinc-500">to {same ? formatTime(newest) : formatDateTime(newest)}</div>}
    </div>
  );
}

function ArchiveTable({ archives, admin, selectedId, onSelect, onEdit }: TableProps & { archives: DestinationInfo[] }) {
  return (
    <Table>
      <THead>
        <TH className="w-[26%]">Archive</TH>
        <TH>Status</TH>
        <TH>Keeps</TH>
        <TH className="text-right">Events</TH>
        <TH className="text-right">Size</TH>
        <TH priority={3}>Covers</TH>
        <TH>Last write</TH>
        <TH className="w-20" />
      </THead>
      <tbody>
        {archives.map((d) => {
          const a = d.archive;
          return (
            <TR key={d.id} onClick={() => onSelect(d.id)} selected={d.id === selectedId} className={clsx(!d.enabled && 'opacity-60')}>
              <TD className="max-w-[22rem]">
                <NameCell d={d} />
              </TD>
              <TD>
                <DestinationStatusBadge status={d.status} message={d.statusMessage} />
              </TD>
              <TD className="max-w-[14rem]">
                <ScopeCell d={d} />
              </TD>
              <TD className="text-right text-xs whitespace-nowrap">
                <Num value={a?.events} className="text-sm" />
                <div className="text-zinc-600 tabular-nums">
                  {formatNumber(a?.files ?? 0)} file{a?.files === 1 ? '' : 's'}
                </div>
              </TD>
              <TD className="text-right text-xs whitespace-nowrap tabular-nums">
                <div className="text-zinc-300">{formatBytes(a?.bytes ?? 0)}</div>
                {!!a?.rawBytes && !!a.bytes && <div className="text-zinc-600">{(a.rawBytes / a.bytes).toFixed(1)}× compressed</div>}
              </TD>
              <TD priority={3}>{a?.oldest ? <Covers oldest={a.oldest} newest={a.newest} /> : <span className="text-xs text-zinc-600">—</span>}</TD>
              <TD>
                <LastActivity d={d} />
              </TD>
              <TD onClick={(e) => e.stopPropagation()}>
                <RowActions d={d} admin={admin} onEdit={() => onEdit(d)} />
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

function ForwarderTable({ forwarders, admin, selectedId, onSelect, onEdit }: TableProps & { forwarders: DestinationInfo[] }) {
  const counts = useRecentCounts();
  return (
    <Table>
      <THead>
        <TH className="w-[30%]">Forwarder</TH>
        <TH>Status</TH>
        <TH>Sends</TH>
        <TH className="text-right">Sent · 24h</TH>
        <TH className="text-right">Failed · 24h</TH>
        <TH priority={3} className="text-right">Queued</TH>
        <TH>Last delivery</TH>
        <TH className="w-20" />
      </THead>
      <tbody>
        {forwarders.map((d) => {
          const c = counts.data?.destinations[d.id];
          return (
            <TR key={d.id} onClick={() => onSelect(d.id)} selected={d.id === selectedId} className={clsx(!d.enabled && 'opacity-60')}>
              <TD className="max-w-[22rem]">
                <NameCell d={d} />
              </TD>
              <TD>
                <DestinationStatusBadge status={d.status} message={d.statusMessage} />
              </TD>
              <TD className="max-w-[14rem]">
                <ScopeCell d={d} />
              </TD>
              <TD className="text-right">
                <Num value={c?.sent} />
              </TD>
              <TD className="text-right">
                <Num value={(c?.failed ?? 0) + (c?.dropped ?? 0)} zero="text-zinc-600" className={(c?.failed ?? 0) + (c?.dropped ?? 0) ? 'text-rose-300' : undefined} />
              </TD>
              <TD priority={3} className="text-right">
                <Num value={d.stats.queued} />
              </TD>
              <TD>
                <LastActivity d={d} />
              </TD>
              <TD onClick={(e) => e.stopPropagation()}>
                <RowActions d={d} admin={admin} onEdit={() => onEdit(d)} />
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

// ---------------------------------------------------------------- drawer

function TestBanner({ result }: { result: DestinationTestResult }) {
  return (
    <div
      className={clsx(
        'flex items-start gap-2 rounded-lg border px-3 py-2 text-xs',
        result.ok ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200' : 'border-rose-500/30 bg-rose-500/10 text-rose-200',
      )}
      role="status"
    >
      {result.ok ? <CircleCheck className="mt-px size-3.5 shrink-0" /> : <CircleX className="mt-px size-3.5 shrink-0" />}
      <div className="min-w-0 flex-1 break-words">{result.message}</div>
      <span className="shrink-0 tabular-nums opacity-70">{formatMs(result.tookMs)}</span>
    </div>
  );
}

const FACILITIES = ['kern', 'user', 'mail', 'daemon', 'auth', 'syslog', 'lpr', 'news', 'uucp', 'cron', 'authpriv', 'ftp', 'ntp', 'audit', 'alert', 'clock', 'local0', 'local1', 'local2', 'local3', 'local4', 'local5', 'local6', 'local7'];

/** The non-secret settings worth showing, as label/value pairs. */
function settingsOf(d: DestinationInfo): Array<[string, ReactNode]> {
  const c = d.config;
  const mono = (v: string) => <span className="font-mono text-xs">{v}</span>;
  const out: Array<[string, ReactNode]> = [];
  switch (d.type) {
    case 'local':
      out.push(['Directory', mono(str(c, 'directory'))]);
      break;
    case 's3':
      out.push(['Bucket', mono(str(c, 'bucket'))], ['Region', str(c, 'region')]);
      if (str(c, 'endpoint')) out.push(['Endpoint', mono(str(c, 'endpoint'))]);
      if (str(c, 'storageClass')) out.push(['Storage class', str(c, 'storageClass')]);
      break;
    case 'http':
      out.push(['URL', mono(str(c, 'url'))], ['Method', str(c, 'method', 'POST')], ['Compression', str(c, 'compression', 'none')]);
      break;
    case 'splunk_hec':
      out.push(['URL', mono(str(c, 'url'))]);
      if (str(c, 'index')) out.push(['Index', str(c, 'index')]);
      if (str(c, 'sourcetype')) out.push(['Sourcetype', str(c, 'sourcetype')]);
      if (str(c, 'source')) out.push(['Source', str(c, 'source')]);
      break;
    case 'elasticsearch':
      out.push(['URL', mono(str(c, 'url'))], ['Index', mono(str(c, 'index'))], ['Authentication', str(c, 'auth', 'none').replace('_', ' ')]);
      if (str(c, 'pipeline')) out.push(['Ingest pipeline', str(c, 'pipeline')]);
      break;
    case 'datadog':
      out.push(['Site', str(c, 'site')], ['Compression', str(c, 'compression', 'gzip')]);
      if (str(c, 'url')) out.push(['Intake URL', mono(str(c, 'url'))]);
      break;
    case 'syslog':
      out.push(
        ['Server', mono(`${str(c, 'host')}:${num(c, 'port', 514)}`)],
        ['Transport', `${str(c, 'protocol', 'tcp').toUpperCase()}${str(c, 'protocol') === 'udp' ? '' : `, ${str(c, 'framing') === 'newline' ? 'newline' : 'octet-counting'} framing`}`],
        ['Facility', FACILITIES[num(c, 'facility', 16)] ?? String(num(c, 'facility', 16))],
      );
      break;
    case 'otlp':
      out.push(['Endpoint', mono(str(c, 'endpoint'))], ['Compression', str(c, 'compression', 'none')]);
      break;
  }
  if (d.kind === 'archive') {
    if (str(c, 'prefix')) out.push(['Prefix', mono(str(c, 'prefix'))]);
    out.push(['Writes a file', `every ${num(c, 'flushIntervalSeconds', 60)}s or at ${settingBytes(num(c, 'maxFileBytes', 5_000_000))} uncompressed`]);
  } else {
    const b = sub(c, 'batching');
    const wait = num(b, 'maxWaitMs', DEFAULT_BATCHING.maxWaitMs);
    out.push([
      'Batches',
      `up to ${pluralize(num(b, 'maxEvents', DEFAULT_BATCHING.maxEvents), 'event')} or ${settingBytes(num(b, 'maxBytes', DEFAULT_BATCHING.maxBytes))}, every ${wait % 1000 ? formatMs(wait) : formatInterval(wait / 1000)}`,
    ]);
  }
  const buf = sub(c, 'buffer');
  out.push(
    ['Buffer', `${pluralize(num(buf, 'maxEvents', 10_000), 'event')}, ${str(buf, 'whenFull', 'drop_newest') === 'block' ? 'blocks ingestion when full' : 'drops new events when full'}`],
    ['Retries', `${num(c, 'maxRetries', d.kind === 'archive' ? 8 : 6)} with backoff, then dead-lettered`],
  );
  const secrets = Object.entries(d.secrets).flatMap(([k, v]) => (k === 'headers' && typeof v === 'object' ? Object.keys(v).map((h) => `header ${h}`) : [SECRET_LABELS[k] ?? k]));
  out.push(['Secrets', secrets.length ? secrets.join(', ') : <span className="text-zinc-500">none set</span>]);
  return out;
}

function DestinationDrawer({ destination: d, admin, onClose, onEdit }: { destination: DestinationInfo; admin: boolean; onClose: () => void; onEdit: () => void }) {
  const actions = useDestinationActions();
  const [result, setResult] = useState<DestinationTestResult | null>(null);
  const href = useTabHref();
  const s = d.stats;
  const test = useMutation({
    mutationFn: () => pipelinesApi.testSaved(d.id),
    onSuccess: setResult,
    onError: (err) => toast.error(errorMessage(err)),
  });
  useEffect(() => setResult(null), [d.id]);

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          {d.name} <DestinationStatusBadge status={d.status} message={d.statusMessage} />
        </span>
      }
      description={
        <span className="flex min-w-0 items-center gap-1.5">
          {DESTINATION_INFO[d.type].label} · <span className="truncate font-mono text-[11px]">{destinationTarget(d)}</span>
        </span>
      }
      footer={
        admin && (
          <div className="flex w-full items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash2 />}
              onClick={() =>
                void actions.askDelete(d).then((ok) => {
                  if (ok) onClose();
                })
              }
            >
              Delete
            </Button>
            <div className="ml-auto flex gap-2">
              <Button size="sm" icon={<FlaskConical />} loading={test.isPending} onClick={() => test.mutate()}>
                Test connection
              </Button>
              <Button size="sm" icon={<Pencil />} onClick={onEdit}>
                Edit
              </Button>
            </div>
          </div>
        )
      }
    >
      <div className="space-y-5">
        {result && <TestBanner result={result} />}
        {d.status === 'failed' && d.statusMessage && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            <div className="font-medium">Could not start</div>
            <div className="mt-0.5 break-words">{d.statusMessage}</div>
          </div>
        )}
        {d.status !== 'failed' && isFailing(d) && s.lastError && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
            <div className="font-medium">
              Last delivery failed <RelativeTime value={s.lastErrorAt} />
            </div>
            <div className="mt-0.5 break-words text-amber-200/80">{s.lastError}</div>
          </div>
        )}
        {d.kind === 'archive' && d.archive ? (
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Files" value={formatNumber(d.archive.files)} sub={d.archive.newest ? <>newest <RelativeTime value={d.archive.newest} /></> : 'None written yet'} />
            <Stat label="Events" value={<Num value={d.archive.events} className="text-zinc-50" />} sub={d.archive.oldest ? `since ${formatDateTime(d.archive.oldest)}` : undefined} />
            <Stat
              label="Stored"
              value={formatBytes(d.archive.bytes)}
              sub={d.archive.bytes ? `${formatBytes(d.archive.rawBytes)} raw · ${(d.archive.rawBytes / d.archive.bytes).toFixed(1)}×` : undefined}
            />
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Sent" value={<Num value={s.sentEvents} className="text-zinc-50" />} sub={`${formatBytes(s.sentBytes)} in total`} />
            <Stat label="Queued" value={formatNumber(s.queued)} sub="waiting on this node" />
            <Stat
              label="Lost"
              value={<Num value={s.deadLetterEvents + s.droppedEvents} className={s.deadLetterEvents + s.droppedEvents ? 'text-rose-300' : 'text-zinc-50'} />}
              sub={`${pluralize(s.failedBatches, 'failed batch', 'failed batches')} · ${formatNumber(s.droppedEvents)} buffer drops`}
              tone={s.deadLetterEvents + s.droppedEvents ? 'rose' : undefined}
            />
          </div>
        )}
        <section>
          <h4 className="mb-2 text-[13px] font-semibold text-zinc-200">Settings</h4>
          <div className="rounded-lg border border-zinc-800 px-3 py-2">
            <DescriptionList
              items={[
                ['Signal', <SignalBadge key="s" signal={d.signal} />],
                ['Receives', <QueryText key="q" query={d.query} signal={d.signal} />],
                ['Dropped events', d.includeDropped ? 'Included (also gets what pipelines and quotas drop)' : 'Not included'],
                ...settingsOf(d),
                ['Last success', s.lastSuccessAt ? <RelativeTime key="ls" value={s.lastSuccessAt} /> : '—'],
              ]}
            />
          </div>
        </section>
        {d.kind === 'archive' && (
          <section>
            <div className="mb-2 flex items-center justify-between">
              <h4 className="text-[13px] font-semibold text-zinc-200">Files</h4>
              <ButtonLink to={href('rehydration', { archive: d.id })} size="xs" variant="ghost" icon={<ArchiveRestore />}>
                Rehydrate a range
              </ButtonLink>
            </div>
            <ArchiveFiles id={d.id} />
          </section>
        )}
      </div>
    </Drawer>
  );
}

function ArchiveFiles({ id }: { id: string }) {
  const files = useArchiveFiles(id);
  const list: ArchiveFileInfo[] = files.data?.pages.flat() ?? [];
  if (files.isLoading) return <LoadingState label="Loading files…" />;
  if (files.error) return <ErrorState error={files.error} onRetry={() => void files.refetch()} />;
  if (!list.length) return <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-6 text-center text-xs text-zinc-500">No files yet. A file is written at the flush interval while events arrive.</p>;
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800">
      <Table>
        <THead>
          <TH>Path</TH>
          <TH>Events from</TH>
          <TH className="text-right">Events</TH>
          <TH className="text-right">Size</TH>
        </THead>
        <tbody>
          {list.map((f) => (
            <TR key={f.id}>
              <TD className="max-w-[16rem] truncate font-mono text-[11px] text-zinc-300" title={f.path}>
                {f.path}
              </TD>
              <TD className="text-xs whitespace-nowrap text-zinc-400" title={`${f.minTs} – ${f.maxTs}`}>
                {formatDateTime(f.minTs, { second: '2-digit' })} – {formatDateTime(f.maxTs, { month: undefined, day: undefined, second: '2-digit' })}
              </TD>
              <TD className="text-right text-xs">
                <Num value={f.events} className="text-zinc-300" />
              </TD>
              <TD className="text-right text-xs whitespace-nowrap text-zinc-400 tabular-nums" title={`${formatBytes(f.rawBytes)} uncompressed`}>
                {formatBytes(f.bytes)}
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {files.hasNextPage && (
        <div className="border-t border-zinc-800 p-2 text-center">
          <Button size="xs" variant="ghost" loading={files.isFetchingNextPage} onClick={() => void files.fetchNextPage()}>
            Load older files
          </Button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- create / edit

const SECRET_LABELS: Record<string, string> = {
  accessKeyId: 'Access key ID',
  secretAccessKey: 'Secret access key',
  sessionToken: 'Session token',
  token: 'HEC token',
  password: 'Password',
  apiKey: 'API key',
  headers: 'Headers',
};

const ARCHIVE_DEFAULTS = { prefix: '', flushIntervalSeconds: 60, maxFileBytes: 5_000_000, maxRetries: 8, buffer: { maxEvents: 10_000, whenFull: 'drop_newest' } };
const FORWARDER_DEFAULTS = { batching: { ...DEFAULT_BATCHING }, buffer: { maxEvents: 10_000, whenFull: 'drop_newest' }, maxRetries: 6 };

const DEFAULT_CONFIG: Record<DestinationType, Config> = {
  local: { directory: 'logs', ...ARCHIVE_DEFAULTS },
  s3: { bucket: '', region: 'us-east-1', endpoint: '', forcePathStyle: false, storageClass: '', ...ARCHIVE_DEFAULTS },
  http: { url: '', method: 'POST', compression: 'gzip', ...FORWARDER_DEFAULTS },
  splunk_hec: { url: '', index: '', sourcetype: '', source: '', ...FORWARDER_DEFAULTS },
  elasticsearch: { url: '', index: 'opsvorn-%Y.%m.%d', auth: 'none', username: '', pipeline: '', ...FORWARDER_DEFAULTS },
  datadog: { site: 'datadoghq.com', url: '', compression: 'gzip', ...FORWARDER_DEFAULTS },
  syslog: { host: '', port: 514, protocol: 'tcp', framing: 'octet', facility: 16, appName: '', tlsVerify: true, ...FORWARDER_DEFAULTS },
  otlp: { endpoint: '', compression: 'none', ...FORWARDER_DEFAULTS },
};

const DEFAULT_NAME: Record<DestinationType, string> = {
  local: 'Log archive',
  s3: 'S3 log archive',
  http: 'HTTP forwarder',
  splunk_hec: 'Splunk',
  elasticsearch: 'Elasticsearch',
  datadog: 'Datadog',
  syslog: 'Syslog',
  otlp: 'OpenTelemetry collector',
};

const destinationOrder = (type: DestinationType) => (type === 'otlp' ? 0 : type === 'http' ? 1 : type === 'syslog' ? 2 : 3);

interface Draft {
  name: string;
  type: DestinationType;
  signal: PipelineSignal;
  query: string;
  includeDropped: boolean;
  enabled: boolean;
  config: Config;
  /** Saved secrets hold the mask; '' removes one, anything else replaces it. */
  secrets: Record<string, unknown>;
}

function newDraft(type: DestinationType): Draft {
  return {
    name: DEFAULT_NAME[type],
    type,
    signal: 'logs',
    query: '',
    includeDropped: DESTINATION_INFO[type].kind === 'archive',
    enabled: true,
    config: structuredClone(DEFAULT_CONFIG[type]),
    secrets: {},
  };
}

function draftOf(d: DestinationInfo): Draft {
  return {
    name: d.name,
    type: d.type,
    signal: d.signal,
    query: d.query,
    includeDropped: d.includeDropped,
    enabled: d.enabled,
    config: { ...structuredClone(DEFAULT_CONFIG[d.type]), ...structuredClone(d.config) },
    secrets: structuredClone(d.secrets) as Record<string, unknown>,
  };
}

function toInput(draft: Draft): DestinationInput {
  const config = { ...draft.config };
  if (!config.storageClass) delete config.storageClass;
  return {
    name: draft.name.trim(),
    type: draft.type,
    signal: draft.signal,
    query: draft.query.trim(),
    includeDropped: draft.includeDropped,
    enabled: draft.enabled,
    config,
    secrets: draft.secrets,
  };
}

const isSet = (v: unknown) => (typeof v === 'string' ? v.trim() !== '' : false);

/** Problems the server would reject, by field (only what is cheap to know here). */
function draftProblems(d: Draft): Record<string, string | null> {
  const c = d.config;
  const need = (k: string, label: string) => (str(c, k).trim() ? null : `${label} is required`);
  const p: Record<string, string | null> = {
    name: d.name.trim() ? null : 'Name the destination',
    query: queryProblem(d.query),
  };
  const secret = (k: string) => (d.enabled && !isSet(d.secrets[k]) ? `Required while the destination is enabled` : null);
  switch (d.type) {
    case 'local':
      p.directory = need('directory', 'A directory');
      break;
    case 's3':
      p.bucket = need('bucket', 'A bucket');
      p.accessKeyId = secret('accessKeyId');
      p.secretAccessKey = secret('secretAccessKey');
      break;
    case 'http':
      p.url = need('url', 'A URL');
      break;
    case 'splunk_hec':
      p.url = need('url', 'A URL');
      p.token = secret('token');
      break;
    case 'elasticsearch':
      p.url = need('url', 'A URL');
      if (str(c, 'auth') === 'basic') p.username = need('username', 'A username');
      if (str(c, 'auth') === 'api_key') p.apiKey = secret('apiKey');
      break;
    case 'datadog':
      p.apiKey = secret('apiKey');
      break;
    case 'syslog':
      p.host = need('host', 'A host');
      break;
    case 'otlp':
      p.endpoint = need('endpoint', 'An endpoint');
      break;
  }
  return p;
}

function TypePicker({ kind, onPick }: { kind?: DestinationKind; onPick: (t: DestinationType) => void }) {
  const hosted = useHosted();
  const groups: Array<{ kind: DestinationKind; title: string; description: string }> = [
    { kind: 'archive', title: 'Archives', description: 'Keep logs cheaply in storage you own; rehydrate on demand.' },
    { kind: 'forwarder', title: 'Forwarders', description: 'Stream a copy to another tool.' },
  ];
  return (
    <div className="space-y-5">
      {groups
        .filter((g) => !kind || g.kind === kind)
        .map((g) => (
          <section key={g.kind}>
            <h4 className="text-[13px] font-semibold text-zinc-200">{g.title}</h4>
            <p className="mb-2 text-xs text-zinc-500">{g.description}</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {DESTINATION_TYPES.filter((t) => DESTINATION_INFO[t].kind === g.kind && !(hosted && t === 'local')).sort((a, b) => destinationOrder(a) - destinationOrder(b)).map((t) => {
                const info = DESTINATION_INFO[t];
                const Icon = DESTINATION_ICONS[t];
                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => onPick(t)}
                    className="group flex items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-accent-500/[0.04] focus-visible:border-accent-500 focus-visible:outline-none"
                  >
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-400 group-hover:text-accent-300">
                      <Icon className="size-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-x-1.5 text-[13px] font-medium text-zinc-100">
                        {info.label}
                        {info.signals.includes('spans') && <span className="text-[10px] font-normal whitespace-nowrap text-zinc-500">logs · spans</span>}
                      </div>
                      <div className="mt-0.5 text-xs leading-snug text-zinc-500">{info.description}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        ))}
    </div>
  );
}

function SecretInput({
  label,
  value,
  onChange,
  saved,
  required,
  error,
  hint,
}: {
  label: string;
  value: unknown;
  onChange: (v: string) => void;
  saved: boolean;
  required?: boolean;
  error?: string | null | false;
  hint?: ReactNode;
}) {
  const masked = value === SECRET_MASK;
  return (
    <Field
      label={label}
      required={required}
      error={error}
      hint={
        masked ? (
          'Saved and encrypted.'
        ) : saved ? (
          <>
            {value ? 'Replaces the saved value.' : 'Empty removes the saved value.'}{' '}
            <button type="button" className="text-accent-300 hover:underline" onClick={() => onChange(SECRET_MASK)}>
              Keep the saved value
            </button>
          </>
        ) : (
          (hint ?? 'Encrypted at rest and never shown again.')
        )
      }
    >
      {masked ? (
        <div className="flex gap-2">
          <Input value={SECRET_MASK} readOnly disabled className="flex-1" aria-label={label} />
          <Button size="sm" onClick={() => onChange('')}>
            Change
          </Button>
        </div>
      ) : (
        <Input type="password" autoComplete="new-password" value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value)} aria-label={label} />
      )}
    </Field>
  );
}

function DestinationModal({
  destination,
  kind,
  onClose,
  onSaved,
}: {
  destination: DestinationInfo | null;
  kind?: DestinationKind;
  onClose: () => void;
  onSaved: (d: DestinationInfo) => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Draft | null>(() => (destination ? draftOf(destination) : null));
  const [attempted, setAttempted] = useState(false);
  const [result, setResult] = useState<DestinationTestResult | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saved = useMemo(() => new Set(Object.keys(destination?.secrets ?? {})), [destination]);

  const save = useMutation({
    mutationFn: (input: DestinationInput) => {
      if (!destination) return pipelinesApi.createDestination(input);
      const { type: _type, ...patch } = input;
      return pipelinesApi.updateDestination(destination.id, patch);
    },
    onSuccess: (d) => {
      void qc.invalidateQueries({ queryKey: KEYS.destinations });
      toast.success(destination ? 'Destination saved' : `${d.name} created`);
      onSaved(d);
      onClose();
    },
    onError: (err) => setSaveError(errorMessage(err)),
  });
  const test = useMutation({
    mutationFn: (input: DestinationInput) => pipelinesApi.testDraft({ ...input, enabled: false, ...(destination ? { id: destination.id } : {}) }),
    onSuccess: setResult,
    onError: (err) => setResult({ ok: false, message: errorMessage(err), tookMs: 0 }),
  });

  if (!draft) {
    return (
      <Modal open onClose={onClose} title={kind === 'archive' ? 'New archive' : kind === 'forwarder' ? 'New forwarder' : 'New destination'} description="Choose where events should go." size="lg">
        <TypePicker kind={kind} onPick={(t) => setDraft(newDraft(t))} />
      </Modal>
    );
  }

  const info = DESTINATION_INFO[draft.type];
  const problems = draftProblems(draft);
  const invalid = Object.values(problems).some(Boolean);
  const testBlocked = destinationTestBlocked(problems);
  const err = (k: string) => (attempted ? problems[k] : null);
  const set = (patch: Partial<Draft>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    setSaveError(null);
    setResult(null);
  };
  const setConfig = (patch: Config) => set({ config: { ...draft.config, ...patch } });
  const setSecret = (k: string, v: unknown) => set({ secrets: { ...draft.secrets, [k]: v } });
  const submit = () => {
    if (invalid) return setAttempted(true);
    save.mutate(toInput(draft));
  };
  const otherType = () => {
    setDraft(null);
    setAttempted(false);
    setResult(null);
    setSaveError(null);
  };
  const Icon = DESTINATION_ICONS[draft.type];

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Icon />}
      title={destination ? `Edit “${destination.name}”` : `New ${info.label} ${info.kind}`}
      description={info.description}
      footer={
        <div className="flex w-full items-center gap-2">
          {!destination && (
            <Button size="sm" variant="ghost" icon={<ArrowLeft />} onClick={otherType} disabled={test.isPending || save.isPending}>
              Other type
            </Button>
          )}
          <div className="ml-auto flex gap-2">
            <Button size="sm" icon={<FlaskConical />} loading={test.isPending} onClick={() => (testBlocked ? setAttempted(true) : test.mutate({ ...toInput(draft), name: draft.name.trim() || 'Test' }))}>
              Test
            </Button>
            <Button size="sm" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" onClick={submit} loading={save.isPending}>
              {destination ? 'Save' : `Create ${info.kind}`}
            </Button>
          </div>
        </div>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {saveError && <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs break-words text-rose-200">{saveError}</div>}
        {result && <TestBanner result={result} />}
        <FormGrid>
          <Field label="Name" required error={err('name')}>
            <Input value={draft.name} onChange={(e) => set({ name: e.target.value })} maxLength={100} autoFocus />
          </Field>
          {info.signals.length > 1 ? (
            <Field label="Signal">
              <SegmentedControl
                value={draft.signal}
                onChange={(signal) => set({ signal, query: signal === draft.signal ? draft.query : '' })}
                options={info.signals.map((s) => ({ value: s, label: s === 'logs' ? 'Logs' : 'Spans' }))}
              />
            </Field>
          ) : (
            <Field label="Signal">
              <div className="flex h-8 items-center">
                <SignalBadge signal="logs" />
              </div>
            </Field>
          )}
        </FormGrid>
        <Field label={info.kind === 'archive' ? 'Archive' : 'Send'} hint={`Only ${draft.signal} matching this search. Empty: all of them.`} error={err('query')}>
          <QueryInput value={draft.query} onChange={(query) => set({ query })} placeholder={`All ${draft.signal} — e.g. env:production`} />
        </Field>
        <div className="grid grid-cols-1 gap-3 rounded-lg border border-zinc-800 p-3 sm:grid-cols-2">
          <Toggle
            checked={draft.includeDropped}
            onChange={(includeDropped) => set({ includeDropped })}
            label="Include dropped events"
            description={info.kind === 'archive' ? 'Archive what pipelines and quotas drop too, so it can be rehydrated.' : 'Also forward what pipelines and quotas drop.'}
            size="sm"
          />
          <Toggle checked={draft.enabled} onChange={(enabled) => set({ enabled })} label="Enabled" description="Disabled destinations keep their settings and files." size="sm" />
        </div>
        <ConfigFields draft={draft} setConfig={setConfig} setSecret={setSecret} saved={saved} err={err} />
      </form>
    </Modal>
  );
}

function ConfigFields({
  draft,
  setConfig,
  setSecret,
  saved,
  err,
}: {
  draft: Draft;
  setConfig: (patch: Config) => void;
  setSecret: (k: string, v: unknown) => void;
  saved: Set<string>;
  err: (k: string) => string | null | undefined;
}) {
  const c = draft.config;
  const text = (k: string, props: { label: string; placeholder?: string; hint?: ReactNode; required?: boolean; mono?: boolean }) => (
    <Field label={props.label} hint={props.hint} required={props.required} error={err(k)}>
      <Input value={str(c, k)} onChange={(e) => setConfig({ [k]: e.target.value })} placeholder={props.placeholder} mono={props.mono} />
    </Field>
  );
  const secret = (k: string, props: { required?: boolean; hint?: ReactNode } = {}) => (
    <SecretInput label={SECRET_LABELS[k] ?? k} value={draft.secrets[k]} onChange={(v) => setSecret(k, v)} saved={saved.has(k)} required={props.required} error={err(k)} hint={props.hint} />
  );
  const choice = <T extends string>(k: string, label: string, options: Array<{ value: T; label: string }>, fallback: T) => (
    <Field label={label}>
      <SegmentedControl value={str(c, k, fallback) as T} onChange={(v) => setConfig({ [k]: v })} options={options} size="sm" />
    </Field>
  );
  const compression = (fallback: 'none' | 'gzip') =>
    choice(
      'compression',
      'Compression',
      [
        { value: 'gzip', label: 'gzip' },
        { value: 'none', label: 'None' },
      ],
      fallback,
    );
  const headers = (
    <Field label="Headers" hint={Object.values(sub(draft.secrets, 'headers')).includes(SECRET_MASK) ? 'Masked values are kept unless you replace them. Header values are encrypted at rest.' : 'Sent with every request, e.g. Authorization. Values are encrypted at rest and masked afterwards.'}>
      <KeyValueEditor value={sub(draft.secrets, 'headers') as Record<string, string>} onChange={(h) => setSecret('headers', h)} keyPlaceholder="Header" valuePlaceholder="Value" addLabel="Add header" />
    </Field>
  );

  let fields: ReactNode;
  switch (draft.type) {
    case 'local':
      fields = (
        <FormGrid>
          {text('directory', { label: 'Directory', required: true, mono: true, hint: 'Below the data directory’s archives/ folder.' })}
          {text('prefix', { label: 'Prefix', mono: true, placeholder: 'none', hint: 'Added before each date/hour partition.' })}
        </FormGrid>
      );
      break;
    case 's3':
      fields = (
        <>
          <FormGrid>
            {text('bucket', { label: 'Bucket', required: true, mono: true, placeholder: 'acme-log-archive' })}
            {text('region', { label: 'Region', mono: true, placeholder: 'us-east-1' })}
          </FormGrid>
          <FormGrid>
            {text('prefix', { label: 'Prefix', mono: true, placeholder: 'none', hint: 'Key prefix before each date/hour partition.' })}
            <Field label="Storage class" hint="Archive tiers (Glacier, Deep Archive) cannot be rehydrated until restored.">
              <Select
                value={str(c, 'storageClass')}
                onChange={(e) => setConfig({ storageClass: e.target.value })}
                options={[
                  { value: '', label: 'Bucket default' },
                  ...['STANDARD', 'STANDARD_IA', 'ONEZONE_IA', 'INTELLIGENT_TIERING', 'GLACIER_IR', 'GLACIER', 'DEEP_ARCHIVE'].map((v) => ({ value: v, label: v })),
                ]}
              />
            </Field>
          </FormGrid>
          <FormGrid>
            {text('endpoint', { label: 'Endpoint', mono: true, placeholder: 'AWS', hint: 'For MinIO, Cloudflare R2, Wasabi… (path-style URLs).' })}
            <Field label="Addressing">
              <Toggle
                checked={bool(c, 'forcePathStyle', false) || !!str(c, 'endpoint')}
                disabled={!!str(c, 'endpoint')}
                onChange={(forcePathStyle) => setConfig({ forcePathStyle })}
                label="Path-style URLs"
                description="Bucket in the path, not the host name."
                size="sm"
              />
            </Field>
          </FormGrid>
          <FormGrid>
            {secret('accessKeyId', { required: true })}
            {secret('secretAccessKey', { required: true })}
          </FormGrid>
          {secret('sessionToken', { hint: 'Only for temporary credentials.' })}
        </>
      );
      break;
    case 'http':
      fields = (
        <>
          {text('url', { label: 'URL', required: true, mono: true, placeholder: 'https://collector.example.com/ingest' })}
          <div className="flex flex-wrap gap-6">
            {choice(
              'method',
              'Method',
              [
                { value: 'POST', label: 'POST' },
                { value: 'PUT', label: 'PUT' },
              ],
              'POST',
            )}
            {compression('none')}
          </div>
          {headers}
        </>
      );
      break;
    case 'splunk_hec':
      fields = (
        <>
          {text('url', { label: 'HEC URL', required: true, mono: true, placeholder: 'https://splunk.example.com:8088', hint: '/services/collector/event is added unless the URL has a collector path.' })}
          {secret('token', { required: true })}
          <FormGrid cols={3}>
            {text('index', { label: 'Index', placeholder: 'token default' })}
            {text('sourcetype', { label: 'Sourcetype', placeholder: 'opsvorn:log' })}
            {text('source', { label: 'Source', placeholder: 'opsvorn' })}
          </FormGrid>
        </>
      );
      break;
    case 'elasticsearch':
      fields = (
        <>
          <FormGrid>
            {text('url', { label: 'URL', required: true, mono: true, placeholder: 'https://es.example.com:9200' })}
            {text('index', { label: 'Index', mono: true, hint: '%Y, %m and %d become the event’s UTC date.' })}
          </FormGrid>
          {choice(
            'auth',
            'Authentication',
            [
              { value: 'none', label: 'None' },
              { value: 'basic', label: 'Username & password' },
              { value: 'api_key', label: 'API key' },
            ],
            'none',
          )}
          {str(c, 'auth') === 'basic' && (
            <FormGrid>
              {text('username', { label: 'Username', required: true })}
              {secret('password')}
            </FormGrid>
          )}
          {str(c, 'auth') === 'api_key' && secret('apiKey', { required: true, hint: 'The base64 “encoded” API key.' })}
          {text('pipeline', { label: 'Ingest pipeline', placeholder: 'none', hint: 'Runs an Elasticsearch ingest pipeline on every document.' })}
        </>
      );
      break;
    case 'datadog':
      fields = (
        <>
          <FormGrid>
            <Field label="Site">
              <Select value={str(c, 'site', 'datadoghq.com')} onChange={(e) => setConfig({ site: e.target.value })} options={DATADOG_SITES.map((s) => ({ value: s, label: s }))} />
            </Field>
            {secret('apiKey', { required: true })}
          </FormGrid>
          <div className="flex flex-wrap gap-6">{compression('gzip')}</div>
          {text('url', { label: 'Intake URL', mono: true, placeholder: 'from the site', hint: 'Overrides the intake, e.g. for a proxy.' })}
        </>
      );
      break;
    case 'syslog': {
      const protocol = str(c, 'protocol', 'tcp');
      fields = (
        <>
          <FormGrid>
            {text('host', { label: 'Host', required: true, mono: true, placeholder: 'syslog.example.com' })}
            <Field label="Port">
              <NumberInput value={num(c, 'port', 514)} onChange={(v) => setConfig({ port: Math.round(v ?? 514) })} min={1} max={65535} />
            </Field>
          </FormGrid>
          <div className="flex flex-wrap gap-6">
            {choice(
              'protocol',
              'Transport',
              [
                { value: 'tcp', label: 'TCP' },
                { value: 'tls', label: 'TLS' },
                { value: 'udp', label: 'UDP' },
              ],
              'tcp',
            )}
            {protocol !== 'udp' &&
              choice(
                'framing',
                'Framing',
                [
                  { value: 'octet', label: 'Octet counting' },
                  { value: 'newline', label: 'Newline' },
                ],
                'octet',
              )}
          </div>
          {protocol === 'udp' && <p className="text-[11px] text-amber-300/90">UDP messages are cut at 8 KB and losses are not detected.</p>}
          <FormGrid>
            <Field label="Facility">
              <Select value={String(num(c, 'facility', 16))} onChange={(e) => setConfig({ facility: Number(e.target.value) })} options={FACILITIES.map((f, i) => ({ value: String(i), label: `${f} (${i})` }))} />
            </Field>
            {text('appName', { label: 'App name', placeholder: 'the event’s service', hint: 'The APP-NAME of each message.' })}
          </FormGrid>
          {protocol === 'tls' && (
            <Toggle checked={bool(c, 'tlsVerify', true)} onChange={(tlsVerify) => setConfig({ tlsVerify })} label="Verify the server certificate" description="Turn off only for self-signed test servers." size="sm" />
          )}
        </>
      );
      break;
    }
    case 'otlp':
      fields = (
        <>
          {text('endpoint', { label: 'Endpoint', required: true, mono: true, placeholder: 'http://otel-collector:4318', hint: `${draft.signal === 'logs' ? '/v1/logs' : '/v1/traces'} is added unless the URL already ends with it.` })}
          <div className="flex flex-wrap gap-6">{compression('none')}</div>
          {headers}
        </>
      );
      break;
  }

  return (
    <>
      <div className="space-y-4">{fields}</div>
      <Delivery draft={draft} setConfig={setConfig} />
    </>
  );
}

function Delivery({ draft, setConfig }: { draft: Draft; setConfig: (patch: Config) => void }) {
  const [open, setOpen] = useState(false);
  const c = draft.config;
  const archive = DESTINATION_INFO[draft.type].kind === 'archive';
  const b = sub(c, 'batching');
  const buf = sub(c, 'buffer');
  const setBatch = (patch: Config) => setConfig({ batching: { ...b, ...patch } });
  const setBuffer = (patch: Config) => setConfig({ buffer: { ...buf, ...patch } });
  return (
    <div className="rounded-lg border border-zinc-800">
      <button type="button" className="flex w-full items-center justify-between px-3 py-2 text-left text-[13px] text-zinc-300 hover:text-zinc-100" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="font-medium">{archive ? 'Files & delivery' : 'Batching & delivery'}</span>
        <span className="text-xs text-zinc-500">
          {archive
            ? `a file every ${num(c, 'flushIntervalSeconds', 60)}s · ${pluralize(num(c, 'maxRetries', 8), 'retry', 'retries')}`
            : `${pluralize(num(b, 'maxEvents', DEFAULT_BATCHING.maxEvents), 'event')} / ${formatMs(num(b, 'maxWaitMs', DEFAULT_BATCHING.maxWaitMs))} · ${pluralize(num(c, 'maxRetries', 6), 'retry', 'retries')}`}
        </span>
      </button>
      {open && (
        <div className="space-y-4 border-t border-zinc-800 p-3">
          {archive ? (
            <FormGrid>
              <Field label="Write a file at least every" hint="While events arrive.">
                <NumberInput value={num(c, 'flushIntervalSeconds', 60)} onChange={(v) => setConfig({ flushIntervalSeconds: Math.round(v ?? 60) })} min={1} max={3600} suffix="s" />
              </Field>
              <Field label="Or when a file reaches" hint="Uncompressed size.">
                <NumberInput value={Math.round(num(c, 'maxFileBytes', 5_000_000) / 1e5) / 10} onChange={(v) => setConfig({ maxFileBytes: Math.round((v ?? 5) * 1e6) })} min={0.02} max={200} step={1} suffix="MB" />
              </Field>
            </FormGrid>
          ) : (
            <FormGrid cols={3}>
              <Field label="Batch up to">
                <NumberInput value={num(b, 'maxEvents', DEFAULT_BATCHING.maxEvents)} onChange={(v) => setBatch({ maxEvents: Math.round(v ?? DEFAULT_BATCHING.maxEvents) })} min={1} max={100000} suffix="events" />
              </Field>
              <Field label="Or">
                <NumberInput value={Math.round(num(b, 'maxBytes', DEFAULT_BATCHING.maxBytes) / 1e3)} onChange={(v) => setBatch({ maxBytes: Math.round((v ?? 1000) * 1e3) })} min={1} max={20000} suffix="KB" />
              </Field>
              <Field label="Send at least every">
                <NumberInput value={num(b, 'maxWaitMs', DEFAULT_BATCHING.maxWaitMs)} onChange={(v) => setBatch({ maxWaitMs: Math.round(v ?? DEFAULT_BATCHING.maxWaitMs) })} min={50} max={300000} step={100} suffix="ms" />
              </Field>
            </FormGrid>
          )}
          <FormGrid cols={3}>
            <Field label="Buffer" hint="Events held per node while sending is slow or failing.">
              <NumberInput value={num(buf, 'maxEvents', 10_000)} onChange={(v) => setBuffer({ maxEvents: Math.round(v ?? 10_000) })} min={100} max={1_000_000} step={1000} suffix="events" />
            </Field>
            <Field label="When full">
              <Select
                value={str(buf, 'whenFull', 'drop_newest')}
                onChange={(e) => setBuffer({ whenFull: e.target.value })}
                options={[
                  { value: 'drop_newest', label: 'Drop new events' },
                  { value: 'block', label: 'Slow down ingestion (≤ 5 s)' },
                ]}
              />
            </Field>
            <Field label="Retries" hint="With backoff; then the batch is dead-lettered.">
              <NumberInput value={num(c, 'maxRetries', archive ? 8 : 6)} onChange={(v) => setConfig({ maxRetries: Math.round(v ?? 6) })} min={0} max={20} />
            </Field>
          </FormGrid>
        </div>
      )}
    </div>
  );
}
