import { clsx } from 'clsx';
import { ArrowRight, Check, Database, KeyRound, Pencil, Plus, Radar, Radio, Router, Siren, SlidersHorizontal, Tag, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import type { CollectorKind, CollectorStatus, DiscoveredAgent, EndpointKind, NetworkDiscovery, NetworkEndpoint, NetworkExporter, NetworkSettings, NetworkSettingsView } from '@shared/network';
import { COLLECTOR_KINDS, COLLECTOR_LABELS, DEFAULT_COLLECTOR_PORTS, ENDPOINT_KINDS, FLOW_FORMAT_LABELS } from '@shared/network';
import { CopyButton, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, NumberInput, SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { LocationField, LocationTag } from '../../components/location';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan, useHosted } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatNumber, formatMs, pluralize } from '../../lib/format';
import { KEY_PLACEHOLDER } from '../agent/install';
import { useTelemetrySetup } from '../data-sources/api';
import { useDebounced, useDocumentTitle, useServices } from '../../lib/hooks';
import { AGENT_ADDRESS, AGENT_FLOW_PORT, AGENT_TRAP_PORT, agentCommand } from './agent';
import {
  useAddDiscovered,
  useCollectors,
  useCreateEndpoint,
  useDeleteEndpoint,
  useDiscoveries,
  useEndpoints,
  useExporters,
  useNetworkSettings,
  useRenameExporter,
  useSaveSettings,
  useStartDiscovery,
  useUpdateEndpoint,
  type SettingsPatch,
} from './api';
import { collectorActivity, collectorTone } from './Overview';
import { Banner, devicePath, Dot, ENDPOINT_KIND_LABELS, flowsHref, kindIcon, NetworkNav } from './parts';

/** The server returns stored secrets as this mask. */
const MASK = '••••••••';
const MAX_COMMUNITIES = 20;

const SECTIONS = [
  { id: 'collectors', label: 'Collectors' },
  { id: 'traps', label: 'SNMP traps' },
  { id: 'processing', label: 'Processing & retention' },
  { id: 'exporters', label: 'Exporters' },
  { id: 'labels', label: 'Endpoint labels' },
  { id: 'discovery', label: 'Discovery' },
];

export default function NetworkSettingsPage() {
  useDocumentTitle('Network settings');
  const settings = useNetworkSettings();
  const collectors = useCollectors();
  const hosted = useHosted();
  const isAdmin = useCan('admin');
  const { hash } = useLocation();
  const loaded = Boolean(settings.data);
  const [active, setActive] = useState(SECTIONS[0]!.id);

  // Deep links (#traps, #discovery…) land on their section once the page has content.
  useEffect(() => {
    if (!loaded || !hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  useEffect(() => {
    if (!loaded) return;
    const els = SECTIONS.map((s) => document.getElementById(s.id)).filter((e): e is HTMLElement => !!e);
    const io = new IntersectionObserver(
      (entries) => {
        const top = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (top) setActive(top.target.id);
      },
      { rootMargin: '0px 0px -65% 0px' },
    );
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [loaded]);

  return (
    <>
      <PageHeader
        icon={<SlidersHorizontal />}
        title="Network settings"
        description="Flow and trap collectors, retention, exporter names, endpoint labels and SNMP discovery."
        meta={!isAdmin && <span className="text-xs text-zinc-500">Collector, trap and retention settings can only be changed by admins.</span>}
      />
      <NetworkNav />
      {settings.isLoading ? (
        <LoadingState label="Loading settings…" />
      ) : settings.error || !settings.data ? (
        <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[168px_minmax(0,1fr)]">
          <nav aria-label="Settings sections" className="sticky top-4 hidden self-start lg:block">
            <ul className="space-y-0.5 border-l border-zinc-800">
              {SECTIONS.map((s) => (
                <li key={s.id}>
                  <Link
                    to={{ hash: s.id }}
                    replace
                    onClick={() => document.getElementById(s.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                    className={clsx(
                      '-ml-px block border-l-2 py-1 pl-3 text-[13px] transition-colors',
                      active === s.id ? 'border-accent-500 text-zinc-100' : 'border-transparent text-zinc-500 hover:text-zinc-300',
                    )}
                  >
                    {s.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <div className="min-w-0 space-y-5">
            <Anchor id="collectors">
              {hosted ? <AgentCollectors status={collectors.data} /> : <CollectorsSection view={settings.data} status={collectors.data} canEdit={isAdmin} />}
            </Anchor>
            <Anchor id="traps">
              <TrapsSection view={settings.data} status={hosted ? undefined : collectors.data?.find((c) => c.kind === 'traps')} canEdit={isAdmin} />
            </Anchor>
            <Anchor id="processing">
              <ProcessingSection settings={settings.data.settings} canEdit={isAdmin} />
            </Anchor>
            <Anchor id="exporters">
              <ExportersSection />
            </Anchor>
            <Anchor id="labels">
              <LabelsSection />
            </Anchor>
            <Anchor id="discovery">
              <DiscoverySection />
            </Anchor>
          </div>
        </div>
      )}
    </>
  );
}

function Anchor({ id, children }: { id: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-4">
      {children}
    </section>
  );
}

function SaveBar({ dirty, saving, canEdit, onReset, note }: { dirty: boolean; saving: boolean; canEdit: boolean; onReset: () => void; note?: ReactNode }) {
  if (!canEdit) return null;
  return (
    <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 pt-4">
      {note && <span className="mr-auto text-xs text-zinc-500">{note}</span>}
      {dirty && (
        <Button variant="ghost" onClick={onReset}>
          Discard
        </Button>
      )}
      <Button type="submit" variant="primary" disabled={!dirty} loading={saving}>
        Save
      </Button>
    </div>
  );
}

function Snippet({ code, className }: { code: string; className?: string }) {
  return (
    <div className={clsx('relative rounded-md border border-zinc-800 bg-zinc-950/80', className)}>
      <pre className="overflow-x-auto p-3 pr-12 font-mono text-[11.5px] leading-relaxed text-zinc-300">{code}</pre>
      <div className="absolute top-1.5 right-1.5">
        <CopyButton text={code} size="xs" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- collectors

interface CollectorForm {
  listenHost: string;
  collectors: Record<CollectorKind, { enabled: boolean; port: number | null }>;
}

const collectorForm = (v: NetworkSettingsView): CollectorForm => ({
  listenHost: v.settings.listenHost,
  collectors: Object.fromEntries(COLLECTOR_KINDS.map((k) => [k, { ...v.settings.collectors[k] }])) as CollectorForm['collectors'],
});

const validPort = (p: number | null): p is number => p !== null && Number.isInteger(p) && p >= 0 && p <= 65535;

function CollectorsSection({ view, status, canEdit }: { view: NetworkSettingsView; status: CollectorStatus[] | undefined; canEdit: boolean }) {
  const host = window.location.hostname || 'opsvorn.example.com';
  const initial = useMemo(() => collectorForm(view), [view]);
  const [form, setForm] = useState(initial);
  const save = useSaveSettings();
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  useEffect(() => setForm(initial), [initial]);
  const badPort = COLLECTOR_KINDS.find((k) => form.collectors[k].enabled && !view.envOverrides[k] && !validPort(form.collectors[k].port));
  const setCollector = (k: CollectorKind, patch: Partial<CollectorForm['collectors'][CollectorKind]>) =>
    setForm((f) => ({ ...f, collectors: { ...f.collectors, [k]: { ...f.collectors[k], ...patch } } }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (badPort) return;
    const body: SettingsPatch = { collectors: {} };
    if (!view.listenHostOverride) body.listenHost = form.listenHost.trim();
    for (const k of COLLECTOR_KINDS) {
      const c = form.collectors[k];
      body.collectors![k] = view.envOverrides[k] ? { enabled: c.enabled } : { enabled: c.enabled, port: c.port ?? DEFAULT_COLLECTOR_PORTS[k] };
    }
    save.mutate(body);
  };

  return (
    <SectionCard
      title="Collectors"
      description="UDP listeners for flow exports and traps. Changes apply immediately; listeners rebind without a restart."
      icon={<Radio />}
    >
      <form onSubmit={submit} className="space-y-4">
        <div className="overflow-hidden rounded-lg border border-zinc-800">
          {COLLECTOR_KINDS.map((k) => {
            const c = form.collectors[k];
            const env = view.envOverrides[k];
            const live = status?.find((s) => s.kind === k);
            const tone = live ? collectorTone(live) : null;
            return (
              <div key={k} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-zinc-800/70 px-3 py-2.5 last:border-b-0">
                <Toggle checked={c.enabled} onChange={(v) => setCollector(k, { enabled: v })} disabled={!canEdit} size="sm" label={<span className="text-[13px] text-zinc-100">{COLLECTOR_LABELS[k]}</span>} className="w-44" />
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-xs text-zinc-500">udp/</span>
                  {env ? (
                    <span className="tabular font-mono text-[13px] text-zinc-200" title={`Set by the ${env.variable} environment variable`}>
                      {env.port}
                    </span>
                  ) : (
                    <NumberInput value={c.port} onChange={(v) => setCollector(k, { port: v })} min={0} max={65535} disabled={!canEdit || !c.enabled} inputSize="sm" className="w-24" />
                  )}
                  {env && (
                    <Badge tone="slate" title={`Set by the ${env.variable} environment variable`}>
                      {env.variable}
                    </Badge>
                  )}
                </div>
                <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-zinc-500">
                  {tone && live && (
                    <>
                      <Dot className={tone.dot} />
                      <span className={clsx(live.error ? 'text-rose-300' : live.listening ? 'text-zinc-300' : 'text-zinc-500', 'truncate')} title={live.error ?? undefined}>
                        {live.error ?? (live.enabled ? (live.listening ? `Listening on udp/${live.boundPort ?? live.port}` : 'Starting…') : 'Disabled')}
                      </span>
                      {live.enabled && live.listening && (
                        <span className="tabular truncate">
                          · {formatCompact(live.datagrams)} {live.datagrams === 1 ? 'datagram' : 'datagrams'}{live.dropped ? ` · ${formatCompact(live.dropped)} undecodable` : ''}
                          {live.lastDatagramAt ? (
                            <>
                              {' · last '}
                              <RelativeTime value={live.lastDatagramAt} />
                            </>
                          ) : (
                            ' · nothing received yet'
                          )}
                        </span>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {badPort && <p className="text-xs text-rose-300">Enter a port between 0 and 65535 for {COLLECTOR_LABELS[badPort]}.</p>}
        <FormGrid>
          <Field
            label="Listen address"
            hint={
              view.listenHostOverride ? (
                <>
                  Set by <code className="font-mono">OPSVORN_NETWORK_LISTEN_HOST</code>.
                </>
              ) : (
                '0.0.0.0 listens on every interface; use a private address to keep the collectors off the internet.'
              )
            }
          >
            <Input value={view.listenHostOverride ?? form.listenHost} onChange={(e) => setForm((f) => ({ ...f, listenHost: e.target.value }))} disabled={!canEdit || !!view.listenHostOverride} mono />
          </Field>
          <div className="self-end pb-1 text-xs leading-relaxed text-zinc-500">
            Collectors may share a port: every datagram is recognised by its format. The defaults avoid privileged ports, so traps use 9162 rather than 162.
          </div>
        </FormGrid>
        <ExporterSetup
          host={host}
          port={(k) => status?.find((s) => s.kind === k)?.boundPort ?? view.envOverrides[k]?.port ?? view.settings.collectors[k].port}
          hint={`Use the address your devices reach this server on; ${host} is the one your browser used.`}
        />
        <SaveBar dirty={dirty} saving={save.isPending} canEdit={canEdit} onReset={() => setForm(initial)} />
      </form>
    </SectionCard>
  );
}

type SetupTab = 'cisco' | 'linux' | 'sflow' | 'traps' | 'api';

/** Hosted workspaces receive datagrams through an agent, because devices send unencrypted UDP and only inside their network. */
function AgentCollectors({ status }: { status: CollectorStatus[] | undefined }) {
  const setup = useTelemetrySetup();
  return (
    <SectionCard title="Collectors" description="The Opsvorn Agent receives flow exports and traps in your network and forwards them over HTTPS." icon={<Radio />}>
      <div className="space-y-4">
        <ul className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
          {status?.map((c) => (
            <li key={c.kind} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <Dot className={collectorTone(c, true).dot} />
              <span className="min-w-0 flex-1 text-[13px] text-zinc-200">{COLLECTOR_LABELS[c.kind]}</span>
              <span className="tabular text-xs text-zinc-500">{collectorActivity(c)}</span>
            </li>
          ))}
        </ul>
        <div className="space-y-2">
          <h3 className="text-[13px] font-medium text-zinc-200">1. Install the agent on a Linux machine your devices can reach</h3>
          <Snippet code={agentCommand(setup.data?.baseUrl || window.location.origin, KEY_PLACEHOLDER)} />
          <p className="text-xs leading-relaxed text-zinc-500">
            Create the key under{' '}
            <Link to="/data-sources/keys" className="text-accent-300 hover:text-accent-200">
              Ingest keys
            </Link>
            . Every port of the agent then answers other machines, so let the firewall of this machine admit only your devices. Where the agent already runs, leave out the
            address and the key.
          </p>
        </div>
        <ExporterSetup
          title="2. Point your devices at it"
          host={AGENT_ADDRESS}
          port={(k) => (k === 'traps' ? AGENT_TRAP_PORT : AGENT_FLOW_PORT)}
          hint={`${AGENT_ADDRESS} stands for the address of the machine that runs the agent. All flow formats share one port.`}
        />
      </div>
    </SectionCard>
  );
}

function ExporterSetup({ title = 'Point your exporters here', host, port, hint }: { title?: string; host: string; port: (k: CollectorKind) => number; hint: string }) {
  const [tab, setTab] = useState<SetupTab>('cisco');
  const code: Record<SetupTab, string> = {
    cisco: `flow exporter OPSVORN
 destination ${host}
 transport udp ${port('netflow')}
 export-protocol netflow-v9
!
flow monitor OPSVORN-MONITOR
 exporter OPSVORN
 record netflow ipv4 original-input
!
interface GigabitEthernet0/0
 ip flow monitor OPSVORN-MONITOR input`,
    linux: `# NetFlow v9 from a Linux host or gateway (use -v 10 for IPFIX on port ${port('ipfix')})
softflowd -i eth0 -n ${host}:${port('netflow')} -v 9 -t maxlife=60`,
    sflow: `# /etc/hsflowd.conf (Host sFlow); most switches take the same collector address and port
sflow {
  sampling = 400
  polling = 20
  collector { ip = ${host} udpport = ${port('sflow')} }
}`,
    traps: `! Cisco IOS: send v2c traps to Opsvorn
snmp-server host ${host} version 2c <community> udp-port ${port('traps')}
snmp-server enable traps snmp linkdown linkup coldstart

# Test from any machine with net-snmp (sends linkDown for ifIndex 2)
snmptrap -v 2c -c <community> ${host}:${port('traps')} '' 1.3.6.1.6.3.1.1.5.3 1.3.6.1.2.1.2.2.1.1.2 i 2`,
    api: `# Hosts that see connections themselves (conntrack, eBPF, cloud flow logs) can post flows.
# Use an ingest key from Data sources → Ingest keys.
curl -X POST ${window.location.origin}/v1/network/flows \\
  -H 'Authorization: Bearer vgi_…' -H 'Content-Type: application/json' \\
  -d '{"flows":[{"src":"10.0.1.21","dst":"10.0.11.5","dstPort":5432,"bytes":182000,"packets":140}]}'`,
  };
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/30 p-3">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-medium text-zinc-200">{title}</h3>
          <p className="text-xs text-zinc-500">{hint}</p>
        </div>
        <SegmentedControl<SetupTab>
          size="sm"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'cisco', label: 'Cisco NetFlow' },
            { value: 'linux', label: 'Linux' },
            { value: 'sflow', label: 'sFlow' },
            { value: 'traps', label: 'Traps' },
            { value: 'api', label: 'JSON API' },
          ]}
        />
      </div>
      <Snippet code={code[tab]} />
    </div>
  );
}

// ---------------------------------------------------------------- traps

/** A stored community is referenced by its position (`index`); a new one carries its value. */
type CommunityEntry = { index: number; value?: undefined } | { index?: undefined; value: string };

const TRAP_EVENT_OPTIONS: { value: NetworkSettings['trapEvents']; label: string }[] = [
  { value: 'critical', label: 'Critical traps' },
  { value: 'warning', label: 'Warning and critical traps' },
  { value: 'ok', label: 'Recoveries, warnings and critical traps' },
  { value: 'none', label: 'No events' },
];

function TrapsSection({ view, status, canEdit }: { view: NetworkSettingsView; status: CollectorStatus | undefined; canEdit: boolean }) {
  const stored = view.settings.trapCommunities.length;
  const initialEntries = useMemo<CommunityEntry[]>(() => view.settings.trapCommunities.map((_, index) => ({ index })), [view]);
  const [entries, setEntries] = useState(initialEntries);
  const [trapEvents, setTrapEvents] = useState(view.settings.trapEvents);
  const [draft, setDraft] = useState('');
  const save = useSaveSettings(() => setDraft(''));
  const communitiesDirty = JSON.stringify(entries) !== JSON.stringify(initialEntries);
  const dirty = communitiesDirty || trapEvents !== view.settings.trapEvents || draft.trim() !== '';

  useEffect(() => {
    setEntries(initialEntries);
    setTrapEvents(view.settings.trapEvents);
  }, [initialEntries, view.settings.trapEvents]);

  const add = () => {
    const v = draft.trim();
    if (!v || entries.length >= MAX_COMMUNITIES) return;
    if (!entries.some((e) => e.value === v)) setEntries((l) => [...l, { value: v }]);
    setDraft('');
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const body: SettingsPatch = { trapEvents };
    const pending = draft.trim();
    const all = pending && !entries.some((x) => x.value === pending) && entries.length < MAX_COMMUNITIES ? [...entries, { value: pending }] : entries;
    if (communitiesDirty || all !== entries) {
      // Kept communities go back as the mask at their stored position; removed ones as ''.
      const kept = new Set(all.flatMap((x) => (x.index === undefined ? [] : [x.index])));
      body.trapCommunities = [...Array.from({ length: stored }, (_, i) => (kept.has(i) ? MASK : '')), ...all.flatMap((x) => (x.value === undefined ? [] : [x.value]))];
    }
    save.mutate(body);
  };

  return (
    <SectionCard
      title="SNMP traps"
      description="Which traps are accepted and what they turn into"
      icon={<Siren />}
      actions={
        <Link to="/network/traps" className="inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200">
          Trap log <ArrowRight className="size-3" />
        </Link>
      }
    >
      <form onSubmit={submit} className="space-y-5">
        <Field
          label="Accepted communities"
          hint={
            entries.length
              ? `Traps and informs with any other community are dropped. Stored communities are write-only. ${entries.length} of ${MAX_COMMUNITIES}.`
              : undefined
          }
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {entries.map((x, i) => (
              <span
                key={x.index === undefined ? `new:${x.value}` : `stored:${x.index}`}
                className={clsx(
                  'inline-flex h-7 items-center gap-1.5 rounded-md border pr-1 pl-2 text-xs',
                  x.index === undefined ? 'border-accent-500/40 bg-accent-500/10 text-accent-100' : 'border-zinc-700 bg-zinc-900 text-zinc-300',
                )}
              >
                <KeyRound className="size-3 text-zinc-500" />
                {x.index === undefined ? <span className="font-mono">{x.value}</span> : <span className="font-mono tracking-widest text-zinc-400">{MASK}</span>}
                {x.index === undefined && <span className="text-[10px] tracking-wide text-accent-300 uppercase">new</span>}
                {canEdit && (
                  <button
                    type="button"
                    aria-label="Remove community"
                    className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                    onClick={() => setEntries((l) => l.filter((_, j) => j !== i))}
                  >
                    <X className="size-3" />
                  </button>
                )}
              </span>
            ))}
            {canEdit && entries.length < MAX_COMMUNITIES && (
              <div className="flex items-center gap-1.5">
                <Input
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      add();
                    }
                  }}
                  placeholder="Add a community…"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={256}
                  mono
                  inputSize="sm"
                  className="w-48"
                />
                <Button size="sm" variant="ghost" icon={<Plus />} onClick={add} disabled={!draft.trim()}>
                  Add
                </Button>
              </div>
            )}
          </div>
          {!entries.length && (
            <p className="mt-1 text-xs text-amber-300/90">Any community is accepted. List the communities your devices use so stray and spoofed traps are dropped.</p>
          )}
        </Field>
        <FormGrid>
          <Field label="Record as events" hint={<>Traps at or above this severity appear in <Link to="/events" className="text-zinc-300 hover:underline">Events</Link> next to deploys and config changes.</>}>
            <Select value={trapEvents} onChange={(e) => setTrapEvents(e.target.value as NetworkSettings['trapEvents'])} options={TRAP_EVENT_OPTIONS} disabled={!canEdit} />
          </Field>
          <Field label="Paging">
            <p className="text-xs leading-relaxed text-zinc-400">
              Critical traps (link down, power or fan failure, BGP down…) from a device with a paging service open an alert on that service, and the matching recovery
              trap resolves it. The service's escalation policy decides who is paged; delivery goes through your{' '}
              <Link to="/channels" className="text-zinc-200 hover:underline">
                notification channels
              </Link>
              .
            </p>
          </Field>
        </FormGrid>
        <SaveBar
          dirty={dirty}
          saving={save.isPending}
          canEdit={canEdit}
          onReset={() => {
            setEntries(initialEntries);
            setTrapEvents(view.settings.trapEvents);
            setDraft('');
          }}
          note={
            status &&
            (status.enabled ? (
              <>
                Receiving on <span className="font-mono text-zinc-300">udp/{status.boundPort ?? status.port}</span>
              </>
            ) : (
              <>
                The trap collector is off.{' '}
                <Link to={{ hash: 'collectors' }} onClick={() => document.getElementById('collectors')?.scrollIntoView({ behavior: 'smooth' })} className="text-zinc-300 hover:underline">
                  Turn it on
                </Link>
              </>
            ))
          }
        />
      </form>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- processing

interface ProcessingForm {
  reverseDns: boolean;
  topConversations: number | null;
  retention: { [K in keyof NetworkSettings['retention']]: number | null };
}

const RETENTION_FIELDS: { key: keyof NetworkSettings['retention']; label: string; unit: string; min: number; max: number; hint: string }[] = [
  { key: 'flowsMinuteHours', label: 'Minute flows', unit: 'hours', min: 2, max: 336, hint: 'Ranges up to 6 hours read these' },
  { key: 'flowsHourlyDays', label: 'Hourly flows', unit: 'days', min: 1, max: 400, hint: 'Longer ranges read hourly rollups' },
  { key: 'trapsDays', label: 'Traps', unit: 'days', min: 1, max: 400, hint: 'The trap log' },
  { key: 'pathRunsDays', label: 'Path test runs', unit: 'days', min: 1, max: 400, hint: 'Hop-by-hop history' },
];

function ProcessingSection({ settings, canEdit }: { settings: NetworkSettings; canEdit: boolean }) {
  const initial = useMemo<ProcessingForm>(() => ({ reverseDns: settings.reverseDns, topConversations: settings.topConversations, retention: { ...settings.retention } }), [settings]);
  const [form, setForm] = useState(initial);
  const save = useSaveSettings();
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const invalid =
    form.topConversations === null ||
    form.topConversations < 100 ||
    form.topConversations > 100_000 ||
    RETENTION_FIELDS.some((f) => form.retention[f.key] === null || form.retention[f.key]! < f.min || form.retention[f.key]! > f.max);

  useEffect(() => setForm(initial), [initial]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    save.mutate({ reverseDns: form.reverseDns, topConversations: form.topConversations!, retention: form.retention as NetworkSettings['retention'] });
  };

  return (
    <SectionCard title="Processing & retention" description="How flows are enriched and summarised, and how long network data is kept" icon={<Database />}>
      <form onSubmit={submit} className="space-y-5">
        <div className="grid gap-5 md:grid-cols-2">
          <Toggle
            checked={form.reverseDns}
            onChange={(v) => setForm((f) => ({ ...f, reverseDns: v }))}
            disabled={!canEdit}
            label="Reverse DNS"
            description="Name external addresses seen in flows from their PTR records (cached for an hour). Internal addresses are named from devices, hosts and endpoint labels."
          />
          <Field label="Conversations kept per minute" hint="The busiest conversations are stored each minute; the rest are summed into an “other” row so totals stay exact.">
            <NumberInput
              value={form.topConversations}
              onChange={(v) => setForm((f) => ({ ...f, topConversations: v }))}
              min={100}
              max={100_000}
              step={100}
              disabled={!canEdit}
              className="w-40"
            />
          </Field>
        </div>
        <div>
          <div className="mb-2 text-xs font-medium text-zinc-300">Retention</div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {RETENTION_FIELDS.map((f) => {
              const v = form.retention[f.key];
              const bad = v === null || v < f.min || v > f.max;
              return (
                <Field key={f.key} label={f.label} hint={bad ? undefined : f.hint} error={bad ? `${f.min}–${f.max} ${f.unit}` : undefined}>
                  <NumberInput
                    value={v}
                    onChange={(n) => setForm((s) => ({ ...s, retention: { ...s.retention, [f.key]: n } }))}
                    min={f.min}
                    max={f.max}
                    suffix={f.unit}
                    disabled={!canEdit}
                  />
                </Field>
              );
            })}
          </div>
        </div>
        <SaveBar dirty={dirty} saving={save.isPending} canEdit={canEdit} onReset={() => setForm(initial)} note="Older rows are deleted by the hourly cleanup." />
      </form>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- exporters

function ExportersSection() {
  const exporters = useExporters();
  const canEdit = useCan('responder');
  const [renaming, setRenaming] = useState<NetworkExporter | null>(null);
  const list = exporters.data ?? [];
  return (
    <SectionCard
      title="Exporters"
      description="Routers, switches and hosts sending flows. Names label the exporter in the flow explorer."
      icon={<Router />}
      bodyClassName={list.length ? 'p-0' : undefined}
    >
      {exporters.isLoading ? (
        <LoadingState label="Loading exporters…" />
      ) : exporters.error ? (
        <ErrorState error={exporters.error} onRetry={() => void exporters.refetch()} />
      ) : !list.length ? (
        <EmptyState
          compact
          icon={<Router />}
          title="No exporters yet"
          description="Exporters appear here as soon as their first NetFlow, IPFIX or sFlow datagram arrives. See “Point your exporters here” above."
        />
      ) : (
        <Table>
          <THead>
            <TH>Exporter</TH>
            <TH>Formats</TH>
            <TH className="text-right">Sampling</TH>
            <TH className="text-right">Flows</TH>
            <TH>Interfaces</TH>
            <TH>Device</TH>
            <TH>Last seen</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {list.map((x) => {
              const active = x.interfaces.filter((i) => i.flowInBytes + i.flowOutBytes > 0).length;
              return (
                <TR key={x.ip}>
                  <TD>
                    <Link to={flowsHref({ exporter: x.ip }, { groupBy: 'conversation' })} className="group block min-w-0">
                      <div className="truncate text-[13px] text-zinc-100 group-hover:underline">{x.name ?? x.ip}</div>
                      {x.name && <div className="font-mono text-[11px] text-zinc-500">{x.ip}</div>}
                    </Link>
                  </TD>
                  <TD>
                    <div className="flex flex-wrap gap-1">
                      {x.formats.map((f) => (
                        <Badge key={f} tone={f === 'sflow' ? 'sky' : f === 'agent' ? 'violet' : 'accent'}>
                          {FLOW_FORMAT_LABELS[f]}
                        </Badge>
                      ))}
                    </div>
                  </TD>
                  <TD className="tabular text-right text-xs text-zinc-400">{x.samplingRate && x.samplingRate > 1 ? `1:${formatNumber(x.samplingRate)}` : 'none'}</TD>
                  <TD className="tabular text-right text-xs text-zinc-300" title={`${formatNumber(x.datagrams)} datagrams`}>
                    {formatCompact(x.flows)}
                  </TD>
                  <TD className="text-xs text-zinc-400">
                    {x.interfaces.length ? (
                      <span title={x.interfaces.map((i) => i.name ?? `ifIndex ${i.ifIndex}`).join(', ')}>
                        {active} active of {x.interfaces.length}
                      </span>
                    ) : (
                      <span className="text-zinc-600">none reported</span>
                    )}
                  </TD>
                  <TD className="text-xs">
                    {x.deviceId ? (
                      <Link to={devicePath(x.deviceId)} className="text-zinc-300 hover:underline">
                        Polled device
                      </Link>
                    ) : (
                      <span className="text-zinc-600">Not polled</span>
                    )}
                  </TD>
                  <TD className="text-xs text-zinc-400">
                    <RelativeTime value={x.lastSeenAt} />
                  </TD>
                  <TD>
                    {canEdit && (
                      <IconButton label={`Rename ${x.name ?? x.ip}`} size="sm" onClick={() => setRenaming(x)}>
                        <Pencil />
                      </IconButton>
                    )}
                  </TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      )}
      {renaming && <RenameExporter exporter={renaming} onClose={() => setRenaming(null)} />}
    </SectionCard>
  );
}

function RenameExporter({ exporter, onClose }: { exporter: NetworkExporter; onClose: () => void }) {
  const [name, setName] = useState(exporter.name ?? '');
  const rename = useRenameExporter(onClose);
  return (
    <Modal
      open
      onClose={onClose}
      icon={<Router />}
      title="Rename exporter"
      description={<span className="font-mono">{exporter.ip}</span>}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="network-exporter-form" loading={rename.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form
        id="network-exporter-form"
        onSubmit={(e) => {
          e.preventDefault();
          rename.mutate({ ip: exporter.ip, name: name.trim() || null });
        }}
      >
        <Field label="Name" hint="Leave empty to use the polled device's name or the address.">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="edge-router-1" maxLength={200} autoFocus />
        </Field>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- endpoint labels

function LabelsSection() {
  const canEdit = useCan('responder');
  const [q, setQ] = useState('');
  const debounced = useDebounced(q.trim(), 250);
  const endpoints = useEndpoints(debounced);
  const remove = useDeleteEndpoint();
  const [editing, setEditing] = useState<NetworkEndpoint | 'new' | null>(null);
  const [showSync, setShowSync] = useState(false);
  const list = endpoints.data ?? [];
  const sources = useMemo(() => [...new Set(list.map((e) => e.source))], [list]);

  const del = async (e: NetworkEndpoint) => {
    const ok = await confirmDialog({
      title: `Delete the label for ${e.cidr}?`,
      message: `Flows from and to ${e.cidr} are no longer named “${e.name}”. Stored flows keep their addresses.`,
      confirmLabel: 'Delete label',
      danger: true,
    });
    if (ok) remove.mutate({ id: e.id, cidr: e.cidr });
  };

  return (
    <SectionCard
      title="Endpoint labels"
      description="Name addresses and subnets (pods, VMs, partner networks…) so flows, the map and the explorer group them"
      icon={<Tag />}
      bodyClassName="p-0"
      actions={
        <>
          <Button size="sm" variant="ghost" onClick={() => setShowSync((v) => !v)}>
            {showSync ? 'Hide API' : 'Sync via API'}
          </Button>
          {canEdit && (
            <Button size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
              Add label
            </Button>
          )}
        </>
      }
    >
      {showSync && (
        <div className="border-b border-zinc-800/70 p-4">
          <p className="mb-2 text-xs leading-relaxed text-zinc-400">
            Keep labels in sync from your IPAM, CMDB or a Kubernetes job: each call replaces every label owned by the source (labels it no longer lists are deleted).
            Use an API key with the responder role from{' '}
            <Link to="/profile?tab=api-keys" className="text-zinc-200 hover:underline">
              Profile → API keys
            </Link>
            .
          </p>
          <Snippet
            code={`curl -X PUT ${window.location.origin}/api/v1/network/endpoints/sources/kubernetes \\
  -H 'Authorization: Bearer vgl_…' -H 'Content-Type: application/json' \\
  -d '{"endpoints":[
        {"cidr":"10.42.1.0/24","name":"checkout pods","kind":"pod","service":"checkout"},
        {"cidr":"52.84.0.0/15","name":"CloudFront","kind":"external"}
      ]}'`}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
        <SearchInput value={q} onChange={setQ} placeholder="Search address, name or service…" className="sm:w-72" />
        <span className="tabular ml-auto text-xs text-zinc-500">
          {list.length} label{list.length === 1 ? '' : 's'}
          {sources.length > 1 && ` from ${sources.length} sources`}
        </span>
      </div>
      {endpoints.isLoading ? (
        <LoadingState label="Loading labels…" />
      ) : endpoints.error ? (
        <ErrorState error={endpoints.error} onRetry={() => void endpoints.refetch()} />
      ) : !list.length ? (
        <EmptyState
          compact
          icon={<Tag />}
          title={debounced ? 'No labels match' : 'No labels yet'}
          description={
            debounced
              ? 'Try a different search.'
              : 'Addresses are already named from monitored devices and hosts. Label anything else here, like pod ranges, partner networks or a NAT pool.'
          }
        />
      ) : (
        <div className="max-h-[420px] overflow-y-auto">
          <Table>
            <THead>
              <TH>Address</TH>
              <TH>Name</TH>
              <TH>Kind</TH>
              <TH>Service</TH>
              <TH>Tags</TH>
              <TH>Source</TH>
              <TH className="w-20" />
            </THead>
            <tbody>
              {list.map((e) => {
                const Icon = kindIcon(e.kind);
                return (
                  <TR key={e.id}>
                    <TD className="font-mono text-xs text-zinc-200">
                      <Link to={labelFlowsHref(e)} className="hover:underline" title="Flows to and from this address">
                        {e.cidr}
                      </Link>
                    </TD>
                    <TD className="text-[13px] text-zinc-100">{e.name}</TD>
                    <TD>
                      <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
                        <Icon className="size-3.5 text-zinc-500" />
                        {ENDPOINT_KIND_LABELS[e.kind]}
                      </span>
                    </TD>
                    <TD className="text-xs text-zinc-300">{e.service ?? <span className="text-zinc-600">—</span>}</TD>
                    <TD>
                      <div className="flex max-w-64 flex-wrap gap-1">
                        {Object.entries(e.tags).map(([k, v]) => (
                          <Badge key={k} tone="neutral">
                            {k}:{v}
                          </Badge>
                        ))}
                      </div>
                    </TD>
                    <TD>
                      <Badge tone={e.source === 'ui' ? 'slate' : 'violet'}>{e.source === 'ui' ? 'manual' : e.source}</Badge>
                    </TD>
                    <TD>
                      {canEdit && (
                        <div className="flex justify-end gap-0.5">
                          <IconButton label={`Edit ${e.cidr}`} size="sm" onClick={() => setEditing(e)}>
                            <Pencil />
                          </IconButton>
                          <IconButton label={`Delete ${e.cidr}`} size="sm" onClick={() => void del(e)}>
                            <Trash2 />
                          </IconButton>
                        </div>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        </div>
      )}
      {editing && <LabelModal endpoint={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </SectionCard>
  );
}

/** Flows of a single labelled address, or of the flows named after a subnet label. */
function labelFlowsHref(e: NetworkEndpoint): string {
  return /\/(32|128)$/.test(e.cidr) || !e.cidr.includes('/') ? flowsHref({ ip: e.cidr.replace(/\/\d+$/, '') }) : flowsHref({ q: e.name });
}

interface LabelForm {
  cidr: string;
  name: string;
  kind: EndpointKind;
  service: string;
  tags: Record<string, string>;
}

function LabelModal({ endpoint, onClose }: { endpoint: NetworkEndpoint | null; onClose: () => void }) {
  const [form, setForm] = useState<LabelForm>(() => ({
    cidr: endpoint?.cidr ?? '',
    name: endpoint?.name ?? '',
    kind: endpoint?.kind ?? 'custom',
    service: endpoint?.service ?? '',
    tags: endpoint?.tags ?? {},
  }));
  const [touched, setTouched] = useState(false);
  const create = useCreateEndpoint(onClose);
  const update = useUpdateEndpoint(onClose);
  const set = <K extends keyof LabelForm>(k: K, v: LabelForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const cidr = form.cidr.trim();
  const name = form.name.trim();
  const kinds = ENDPOINT_KINDS.includes(form.kind) ? ENDPOINT_KINDS : [...ENDPOINT_KINDS, form.kind];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!cidr || !name) return;
    const body = { cidr, name, kind: form.kind, service: form.service.trim() || null, tags: form.tags };
    if (endpoint) update.mutate({ id: endpoint.id, body });
    else create.mutate(body);
  };

  return (
    <Modal
      open
      onClose={onClose}
      icon={<Tag />}
      title={endpoint ? `Edit ${endpoint.cidr}` : 'Add endpoint label'}
      description="The most specific label wins when several cover an address."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="network-label-form" loading={create.isPending || update.isPending}>
            {endpoint ? 'Save label' : 'Add label'}
          </Button>
        </>
      }
    >
      <form id="network-label-form" onSubmit={submit} className="space-y-4">
        {endpoint && endpoint.source !== 'ui' && (
          <Banner tone="amber" icon={<Tag />}>
            Synced from <span className="font-medium">{endpoint.source}</span>: the next sync overwrites manual changes.
          </Banner>
        )}
        <FormGrid>
          <Field label="Address or subnet" required error={touched && !cidr ? 'Enter an IP address or CIDR' : undefined}>
            <Input value={form.cidr} onChange={(e) => set('cidr', e.target.value)} placeholder="10.42.1.0/24" mono autoFocus={!endpoint} autoComplete="off" spellCheck={false} />
          </Field>
          <Field label="Name" required error={touched && !name ? 'Enter a name' : undefined}>
            <Input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="checkout pods" maxLength={200} />
          </Field>
        </FormGrid>
        <FormGrid>
          <Field label="Kind">
            <Select value={form.kind} onChange={(e) => set('kind', e.target.value as EndpointKind)} options={kinds.map((k) => ({ value: k, label: ENDPOINT_KIND_LABELS[k] }))} />
          </Field>
          <Field label="Service" hint="Groups the traffic by service in the flow explorer">
            <Input value={form.service} onChange={(e) => set('service', e.target.value)} placeholder="checkout" maxLength={200} />
          </Field>
        </FormGrid>
        <Field label="Tags">
          <KeyValueEditor value={form.tags} onChange={(v) => set('tags', v)} keyPlaceholder="team" valuePlaceholder="payments" />
        </Field>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- discovery

const POLL_INTERVALS = [30, 60, 120, 300, 600];

function DiscoverySection() {
  const isAdmin = useCan('admin');
  const discoveries = useDiscoveries();
  const [selected, setSelected] = useState<string | null>(null);
  const list = discoveries.data ?? [];
  const current = list.find((d) => d.id === selected) ?? list[0] ?? null;

  return (
    <SectionCard title="Discovery" description="Scan a subnet for SNMP agents and add what answers as devices" icon={<Radar />}>
      <div className="space-y-4">
        {isAdmin ? (
          <ScanForm onStarted={(d) => setSelected(d.id)} />
        ) : (
          <p className="text-xs text-zinc-500">Only admins can start scans. Responders can add devices from finished scans.</p>
        )}
        {discoveries.isLoading ? (
          <LoadingState label="Loading scans…" />
        ) : discoveries.error ? (
          <ErrorState error={discoveries.error} onRetry={() => void discoveries.refetch()} />
        ) : !list.length ? (
          <EmptyState compact icon={<Radar />} title="No scans yet" description="Scans probe every address with an SNMP v2c get of sysName, sysDescr and sysObjectID." />
        ) : (
          <div className="grid gap-4 xl:grid-cols-[240px_minmax(0,1fr)]">
            <ul className="space-y-1">
              {list.map((d) => (
                <li key={d.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(d.id)}
                    className={clsx(
                      'w-full cursor-pointer rounded-md border px-3 py-2 text-left transition-colors',
                      current?.id === d.id ? 'border-accent-500/50 bg-accent-500/10' : 'border-zinc-800 hover:border-zinc-700 hover:bg-zinc-900/60',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs text-zinc-100">{d.cidr}</span>
                      <ScanStatus d={d} />
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
                      <span>
                        {d.found.length} found{d.startedBy ? ` · ${d.startedBy}` : ''}
                      </span>
                      <RelativeTime value={d.startedAt} />
                    </div>
                  </button>
                </li>
              ))}
            </ul>
            {current && <DiscoveryResult key={current.id} d={current} />}
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function ScanStatus({ d }: { d: NetworkDiscovery }) {
  if (d.status === 'running') return <Badge tone="sky">{d.total ? Math.floor((d.scanned / d.total) * 100) : 0}%</Badge>;
  if (d.status === 'failed') return <Badge tone="rose">Failed</Badge>;
  return <Badge tone="emerald">Done</Badge>;
}

function ScanForm({ onStarted }: { onStarted: (d: NetworkDiscovery) => void }) {
  const [cidr, setCidr] = useState('');
  const [port, setPort] = useState<number | null>(161);
  const [community, setCommunity] = useState('');
  const [locationId, setLocationId] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const start = useStartDiscovery((d) => {
    setCommunity('');
    onStarted(d);
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!cidr.trim() || !port) return;
    start.mutate({ cidr: cidr.trim(), port, community: community || undefined, locationId });
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/30 p-3">
      <Field label="Subnet" hint="Up to 1,024 addresses (a /22)" error={touched && !cidr.trim() ? 'Enter a subnet' : undefined} className="w-56">
        <Input value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="10.0.0.0/24" mono autoComplete="off" spellCheck={false} />
      </Field>
      <Field label="Port" className="w-24">
        <NumberInput value={port} onChange={setPort} min={1} max={65535} />
      </Field>
      <Field label="Community" hint="Defaults to public; kept for the devices you add" className="w-60">
        <Input value={community} onChange={(e) => setCommunity(e.target.value)} placeholder="public" type="password" autoComplete="new-password" mono />
      </Field>
      <LocationField value={locationId} onChange={setLocationId} className="w-72" />
      <div className="pt-[22px]">
        <Button type="submit" variant="primary" icon={<Radar />} loading={start.isPending}>
          Scan
        </Button>
      </div>
    </form>
  );
}

function DiscoveryResult({ d }: { d: NetworkDiscovery }) {
  const canAdd = useCan('responder');
  const services = useServices();
  const [picks, setPicks] = useState<Record<string, { checked?: boolean; name?: string }>>({});
  const [intervalSeconds, setIntervalSeconds] = useState(60);
  const [serviceId, setServiceId] = useState('');
  const [tags, setTags] = useState<Record<string, string>>({});
  const add = useAddDiscovered(d.id, () => setPicks({}));
  const available = d.found.filter((a) => !a.deviceId);
  const isChecked = (a: DiscoveredAgent) => !a.deviceId && (picks[a.ip]?.checked ?? true);
  const nameOf = (a: DiscoveredAgent) => picks[a.ip]?.name ?? a.sysName ?? a.ip;
  const chosen = available.filter(isChecked);
  const allChecked = available.length > 0 && chosen.length === available.length;
  const setPick = (ip: string, patch: { checked?: boolean; name?: string }) => setPicks((p) => ({ ...p, [ip]: { ...p[ip], ...patch } }));
  const pct = d.total ? Math.min(100, (d.scanned / d.total) * 100) : 0;

  return (
    <div className="min-w-0 rounded-lg border border-zinc-800">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-zinc-800/70 px-3 py-2.5">
        <span className="font-mono text-[13px] text-zinc-100">{d.cidr}</span>
        <span className="font-mono text-xs text-zinc-500">udp/{d.port}</span>
        <LocationTag id={d.locationId} className="text-xs" />
        <span className="tabular text-xs text-zinc-400">
          {formatNumber(d.scanned)} of {formatNumber(d.total)} probed · {d.found.length} answered
        </span>
        <span className="ml-auto text-xs text-zinc-500">
          {d.finishedAt ? (
            <>
              Finished <RelativeTime value={d.finishedAt} />
            </>
          ) : (
            <>
              Started <RelativeTime value={d.startedAt} />
            </>
          )}
        </span>
      </div>
      {d.status === 'running' && (
        <div className="h-1 bg-zinc-900">
          <div className="h-full bg-sky-400 transition-[width] duration-500" style={{ width: `${pct}%` }} />
        </div>
      )}
      {d.status === 'failed' && (
        <div className="p-3">
          <Banner tone="rose" icon={<X />}>
            {d.error ?? 'The scan failed.'}
          </Banner>
        </div>
      )}
      {!d.found.length ? (
        <EmptyState
          compact
          icon={<Radar />}
          title={d.status === 'running' ? 'Scanning…' : 'No SNMP agents answered'}
          description={
            d.status === 'running'
              ? 'Agents appear here as they answer.'
              : 'Check the community, and that the devices and any firewall allow SNMP from the location that scanned.'
          }
        />
      ) : (
        <>
          <Table>
            <THead>
              <TH className="w-8">
                {canAdd && available.length > 0 && (
                  <input
                    type="checkbox"
                    aria-label="Select all"
                    className="accent-accent-500"
                    checked={allChecked}
                    onChange={() => setPicks((p) => Object.fromEntries(available.map((a) => [a.ip, { ...p[a.ip], checked: !allChecked }])))}
                  />
                )}
              </TH>
              <TH>Address</TH>
              <TH>Name</TH>
              <TH>Vendor</TH>
              <TH>Description</TH>
              <TH className="text-right">Latency</TH>
            </THead>
            <tbody>
              {d.found.map((a) => (
                <TR key={a.ip}>
                  <TD>
                    {a.deviceId ? (
                      <Check className="size-3.5 text-emerald-400" aria-label="Already monitored" />
                    ) : (
                      canAdd && <input type="checkbox" aria-label={`Add ${a.ip}`} className="accent-accent-500" checked={isChecked(a)} onChange={(e) => setPick(a.ip, { checked: e.target.checked })} />
                    )}
                  </TD>
                  <TD className="font-mono text-xs text-zinc-200">{a.ip}</TD>
                  <TD>
                    {a.deviceId ? (
                      <Link to={devicePath(a.deviceId)} className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-zinc-200 hover:underline">
                        {a.sysName ?? a.ip}
                        <span className="text-[11px] text-emerald-400">monitored</span>
                      </Link>
                    ) : canAdd ? (
                      <Input value={nameOf(a)} onChange={(e) => setPick(a.ip, { name: e.target.value })} inputSize="sm" className="w-44" disabled={!isChecked(a)} maxLength={200} />
                    ) : (
                      <span className="whitespace-nowrap text-[13px] text-zinc-200">{a.sysName ?? a.ip}</span>
                    )}
                  </TD>
                  <TD className="whitespace-nowrap text-xs text-zinc-300">
                    {a.vendor ?? <span className="text-zinc-600">Unknown</span>}
                    {a.profile && <div className="text-[11px] text-zinc-500">{a.profile} profile</div>}
                  </TD>
                  <TD className="w-full max-w-0 text-xs text-zinc-400" title={a.sysDescr ?? undefined}>
                    <div className="truncate">{a.sysDescr ?? '—'}</div>
                  </TD>
                  <TD className="tabular text-right text-xs text-zinc-400">{formatMs(a.latencyMs)}</TD>
                </TR>
              ))}
            </tbody>
          </Table>
          {canAdd && available.length > 0 && (
            <div className="flex flex-wrap items-end gap-3 border-t border-zinc-800/70 p-3">
              <Field label="Poll every" className="w-36">
                <Select value={String(intervalSeconds)} onChange={(e) => setIntervalSeconds(Number(e.target.value))} options={POLL_INTERVALS.map((s) => ({ value: String(s), label: s < 60 ? pluralize(s, 'second') : s === 60 ? 'Every minute' : `${s / 60} minutes` }))} />
              </Field>
              <Field label="Page service" className="w-52">
                <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} options={[{ value: '', label: 'No paging' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]} />
              </Field>
              <Field label="Tags" className="min-w-64 flex-1">
                <KeyValueEditor value={tags} onChange={setTags} keyPlaceholder="site" valuePlaceholder="ams-1" />
              </Field>
              <Button
                variant="primary"
                icon={<Plus />}
                disabled={!chosen.length}
                loading={add.isPending}
                onClick={() =>
                  add.mutate({
                    picks: chosen.map((a) => ({ ip: a.ip, name: nameOf(a).trim() || undefined })),
                    intervalSeconds,
                    serviceId: serviceId || null,
                    tags,
                  })
                }
              >
                Add {chosen.length} device{chosen.length === 1 ? '' : 's'}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
