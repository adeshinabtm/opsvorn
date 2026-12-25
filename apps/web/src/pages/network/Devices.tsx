import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, CircleCheck, CircleX, Plus, Radar, Router, Zap } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { DeviceStatus, DeviceTestResult, NetworkDevice } from '@shared/network';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, NumberInput, SearchInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { LocationField, LocationTag } from '../../components/location';
import { Modal } from '../../components/overlay';
import { SEVERITIES, SEVERITY_META } from '../../components/status';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDuration, formatMs, pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle, useServices } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { useCreateDevice, useDeviceProfiles, useDevices, useTestDevice, useUpdateDevice, type DeviceInput } from './api';
import { DEVICE_STATUS_META, DEVICE_STATUSES, DeviceStatusDot, devicePath, FilterChip, formatBps, NetworkNav, PctBar } from './parts';

export default function DevicesPage() {
  useDocumentTitle('Network devices');
  const canWrite = useCan('responder');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState(params.get('q') ?? '');
  const debounced = useDebounced(q.trim(), 250);
  const status = useMemo(
    () => (params.get('status') ?? '').split(',').filter((s): s is DeviceStatus => (DEVICE_STATUSES as string[]).includes(s)),
    [params],
  );
  const devices = useDevices(debounced, []);
  const creating = params.get('new') === '1';

  const update = (changes: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(changes)) {
          if (v) p.set(k, v);
          else p.delete(k);
        }
        return p;
      },
      { replace: true },
    );
  const toggleStatus = (s: DeviceStatus) => {
    const next = status.includes(s) ? status.filter((x) => x !== s) : [...status, s];
    update({ status: next.length ? next.join(',') : null });
  };

  const all = devices.data ?? [];
  const counts = Object.fromEntries(DEVICE_STATUSES.map((s) => [s, all.filter((d) => d.status === s).length])) as Record<DeviceStatus, number>;
  const rows = status.length ? all.filter((d) => status.includes(d.status)) : all;
  const unfiltered = !debounced && !devices.isPlaceholderData;

  return (
    <>
      <PageHeader
        icon={<Router />}
        title="Network devices"
        description="Routers, switches, firewalls and access points polled over SNMP: reachability, interfaces, traffic, errors, CPU and memory."
        actions={
          canWrite && (
            <>
              <ButtonLink to="/network/settings#discovery" size="sm" icon={<Radar />}>
                Scan a subnet
              </ButtonLink>
              <Button variant="primary" size="sm" icon={<Plus />} onClick={() => update({ new: '1' })}>
                Add device
              </Button>
            </>
          )
        }
      />
      <NetworkNav />
      {devices.isLoading ? (
        <LoadingState label="Loading devices…" />
      ) : devices.error ? (
        <ErrorState error={devices.error} onRetry={() => void devices.refetch()} />
      ) : unfiltered && all.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Router />}
            title="Monitor your first network device"
            description="Opsvorn polls devices over SNMP v2c every minute: system details, every interface's status, traffic, errors and discards, plus CPU and memory for common vendors. Interfaces going down page the device's service."
            action={
              canWrite ? (
                <div className="flex flex-wrap justify-center gap-2">
                  <Button variant="primary" icon={<Plus />} onClick={() => update({ new: '1' })}>
                    Add a device
                  </Button>
                  <ButtonLink to="/network/settings#discovery" icon={<Radar />}>
                    Scan a subnet
                  </ButtonLink>
                </div>
              ) : (
                <p className="text-xs text-zinc-500">Ask a responder or admin to add devices.</p>
              )
            }
          />
        </Card>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <SearchInput value={q} onChange={(v) => (setQ(v), update({ q: v.trim() || null }))} placeholder="Search name, address, vendor or tag…" className="w-full sm:w-80" />
            <div className="flex flex-wrap items-center gap-1.5">
              {DEVICE_STATUSES.map((s) => (
                <FilterChip key={s} active={status.includes(s)} onClick={() => toggleStatus(s)} dot={DEVICE_STATUS_META[s].dot} label={DEVICE_STATUS_META[s].label} count={counts[s]} />
              ))}
            </div>
            {status.length > 0 && (
              <button type="button" onClick={() => update({ status: null })} className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-300">
                Clear
              </button>
            )}
            <span className="tabular ml-auto text-xs text-zinc-500">
              {rows.length} of {all.length} device{all.length === 1 ? '' : 's'}
            </span>
          </div>
          {rows.length === 0 ? (
            <Card>
              <EmptyState compact icon={<Router />} title="No devices match" description="Try a different search or status filter." />
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <Table>
                <THead>
                  <TH>Device</TH>
                  <TH>Vendor</TH>
                  <TH>Interfaces</TH>
                  <TH>CPU</TH>
                  <TH>Memory</TH>
                  <TH className="text-right">Traffic</TH>
                  <TH>Uptime</TH>
                  <TH>Last poll</TH>
                </THead>
                <tbody>
                  {rows.map((d) => (
                    <DeviceRow key={d.id} device={d} onClick={() => navigate(devicePath(d.id))} />
                  ))}
                </tbody>
              </Table>
            </Card>
          )}
        </>
      )}
      <DeviceFormModal open={creating} onClose={() => update({ new: null })} onSaved={(d) => navigate(devicePath(d.id))} />
    </>
  );
}

function DeviceRow({ device: d, onClick }: { device: NetworkDevice; onClick: () => void }) {
  const ic = d.interfaceCounts;
  return (
    <TR onClick={onClick}>
      <TD>
        <div className="flex items-center gap-2.5">
          <DeviceStatusDot status={d.status} />
          <div className="min-w-0">
            <div className="truncate font-medium text-zinc-100">{d.name}</div>
            <div className="truncate font-mono text-[11px] text-zinc-500">
              {d.host}
              {d.port !== 161 && `:${d.port}`}
              {d.sysName && d.sysName !== d.name && <span className="ml-1.5 font-sans text-zinc-600">{d.sysName}</span>}
              <LocationTag id={d.locationId} className="ml-1.5 align-bottom" />
            </div>
          </div>
        </div>
      </TD>
      <TD className="text-zinc-300">{d.vendor ?? <span className="text-zinc-600">—</span>}</TD>
      <TD>
        {ic.total ? (
          <div className="text-xs">
            <span className="tabular text-zinc-200">
              {ic.up}/{ic.total}
            </span>
            <span className="text-zinc-500"> up</span>
            {ic.down > 0 && <span className="tabular ml-2 text-rose-300">{ic.down} down</span>}
            {ic.adminDown > 0 && <span className="tabular ml-2 text-zinc-500">{ic.adminDown} disabled</span>}
          </div>
        ) : (
          <span className="text-zinc-600">—</span>
        )}
      </TD>
      <TD>
        <PctBar value={d.cpuPct} />
      </TD>
      <TD>
        <PctBar value={d.memPct} />
      </TD>
      <TD className="text-right">
        {d.inBps === null && d.outBps === null ? (
          <span className="text-zinc-600">—</span>
        ) : (
          <div className="tabular text-xs leading-5">
            <div className="text-zinc-200">
              <ArrowDown className="mr-1 inline size-3 text-sky-400" />
              {formatBps(d.inBps)}
            </div>
            <div className="text-zinc-400">
              <ArrowUp className="mr-1 inline size-3 text-violet-400" />
              {formatBps(d.outBps)}
            </div>
          </div>
        )}
      </TD>
      <TD className="tabular text-xs text-zinc-300">{d.uptimeSeconds === null ? <span className="text-zinc-600">—</span> : formatDuration(d.uptimeSeconds)}</TD>
      <TD className="text-xs">
        <RelativeTime value={d.lastPollAt} fallback="Not yet" className="text-zinc-400" />
        {d.lastError && d.status !== 'paused' && (
          <div className="max-w-56 truncate text-[11px] text-rose-300" title={d.lastError}>
            {d.lastError}
          </div>
        )}
      </TD>
    </TR>
  );
}

// ---------------------------------------------------------------- add / edit

interface DeviceForm {
  name: string;
  host: string;
  locationId: string | null;
  port: number | null;
  version: '1' | '2c';
  community: string;
  profile: string;
  intervalSeconds: number | null;
  timeoutMs: number | null;
  retries: number | null;
  serviceId: string;
  severity: Severity;
  alertInterfaces: boolean;
  tags: Record<string, string>;
}

function initialForm(d: NetworkDevice | null): DeviceForm {
  return {
    name: d?.name ?? '',
    host: d?.host ?? '',
    locationId: d?.locationId ?? null,
    port: d?.port ?? 161,
    version: d?.version ?? '2c',
    community: d ? d.community : 'public',
    profile: d?.profile ?? 'auto',
    intervalSeconds: d?.intervalSeconds ?? 60,
    timeoutMs: d?.timeoutMs ?? 2000,
    retries: d?.retries ?? 1,
    serviceId: d?.serviceId ?? '',
    severity: ((d?.severity as Severity) ?? 'high') as Severity,
    alertInterfaces: d?.alertInterfaces ?? true,
    tags: d?.tags ?? {},
  };
}

export function DeviceFormModal({ open, ...rest }: { open: boolean; device?: NetworkDevice | null; onClose: () => void; onSaved?: (d: NetworkDevice) => void }) {
  if (!open) return null;
  return <DeviceFormDialog {...rest} />;
}

function DeviceFormDialog({ device = null, onClose, onSaved }: { device?: NetworkDevice | null; onClose: () => void; onSaved?: (d: NetworkDevice) => void }) {
  const [form, setForm] = useState(() => initialForm(device));
  const [tested, setTested] = useState<DeviceTestResult | null>(null);
  const [touched, setTouched] = useState(false);
  const profiles = useDeviceProfiles();
  const services = useServices();
  const test = useTestDevice();
  const done = (d: NetworkDevice) => {
    onClose();
    onSaved?.(d);
  };
  const create = useCreateDevice(done);
  const save = useUpdateDevice(device?.id ?? '', () => onClose());
  const set = <K extends keyof DeviceForm>(k: K, v: DeviceForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    if (k === 'host' || k === 'locationId' || k === 'port' || k === 'community' || k === 'version') setTested(null);
  };

  const hostOk = form.host.trim().length > 0;
  const name = form.name.trim() || tested?.sysName || form.host.trim();
  const runTest = () =>
    test.mutate(
      {
        host: form.host.trim(),
        locationId: form.locationId,
        port: form.port ?? 161,
        version: form.version,
        community: form.community,
        profile: form.profile,
        timeoutMs: form.timeoutMs ?? 2000,
        retries: 0,
        deviceId: device?.id,
      },
      {
        onSuccess: (r) => {
          setTested(r);
          if (r.ok && r.sysName && !form.name.trim()) setForm((f) => ({ ...f, name: r.sysName! }));
        },
        onError: (err) => setTested({ ok: false, latencyMs: 0, error: err.message, sysName: null, sysDescr: null, sysObjectId: null, vendor: null, profile: null, interfaces: null }),
      },
    );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!hostOk || !name) return;
    const body: DeviceInput = {
      name,
      host: form.host.trim(),
      locationId: form.locationId,
      port: form.port ?? 161,
      version: form.version,
      community: form.community,
      profile: form.profile,
      intervalSeconds: form.intervalSeconds ?? 60,
      timeoutMs: form.timeoutMs ?? 2000,
      retries: form.retries ?? 1,
      serviceId: form.serviceId || null,
      severity: form.severity,
      alertInterfaces: form.alertInterfaces,
      tags: form.tags,
    };
    if (device) save.mutate(body);
    else create.mutate(body);
  };

  const profileName = (id: string | null) => profiles.data?.find((p) => p.id === id)?.name ?? id;
  const pending = create.isPending || save.isPending;
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Router />}
      title={device ? `Edit ${device.name}` : 'Add a network device'}
      description="SNMP v2c (or v1) polling over UDP. Opsvorn reads the system group, the interface tables and vendor CPU and memory OIDs."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="network-device-form" loading={pending}>
            {device ? 'Save device' : 'Add device'}
          </Button>
        </>
      }
    >
      <form id="network-device-form" onSubmit={submit} className="space-y-5">
        <section className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
            <Field label="Address" required hint="IP address or hostname of the SNMP agent" error={touched && !hostOk ? 'Enter an address' : undefined}>
              <Input value={form.host} onChange={(e) => set('host', e.target.value)} placeholder="10.0.0.1" mono autoComplete="off" spellCheck={false} />
            </Field>
            <Field label="Port">
              <NumberInput value={form.port} onChange={(v) => set('port', v)} min={1} max={65535} />
            </Field>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <Field label="Community" hint={device ? 'Leave as is to keep the saved community' : 'Read-only community string'}>
              <Input
                type="password"
                value={form.community}
                onChange={(e) => set('community', e.target.value)}
                onFocus={(e) => device && form.community === device.community && e.currentTarget.select()}
                autoComplete="new-password"
                mono
              />
            </Field>
            <Field label="Version">
              <SegmentedControl
                value={form.version}
                onChange={(v) => set('version', v)}
                options={[
                  { value: '2c', label: 'v2c' },
                  { value: '1', label: 'v1' },
                ]}
              />
            </Field>
          </div>
          <LocationField value={form.locationId} onChange={(v) => set('locationId', v)} />
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" icon={<Zap />} onClick={runTest} loading={test.isPending} disabled={!hostOk}>
              Test connection
            </Button>
            {!tested && !test.isPending && <span className="text-xs text-zinc-500">Checks the address and community without saving.</span>}
          </div>
          {tested && <TestResult result={tested} profileName={profileName} />}
        </section>

        <FormGrid>
          <Field label="Name" required hint="Shown in the UI, metrics and alerts" error={touched && !name ? 'Enter a name' : undefined}>
            <Input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder={tested?.sysName ?? 'core-sw-1'} />
          </Field>
          <Field label="Profile" hint="Which vendor OIDs to read for CPU and memory">
            <Select
              value={form.profile}
              onChange={(e) => set('profile', e.target.value)}
              options={[{ value: 'auto', label: 'Auto-detect from sysObjectID' }, ...(profiles.data ?? []).map((p) => ({ value: p.id, label: `${p.name} (${p.vendor})` }))]}
            />
          </Field>
        </FormGrid>

        <FormGrid cols={3}>
          <Field label="Poll every">
            <NumberInput value={form.intervalSeconds} onChange={(v) => set('intervalSeconds', v)} min={10} max={86_400} suffix="sec" />
          </Field>
          <Field label="Timeout">
            <NumberInput value={form.timeoutMs} onChange={(v) => set('timeoutMs', v)} min={100} max={30_000} step={100} suffix="ms" />
          </Field>
          <Field label="Retries">
            <NumberInput value={form.retries} onChange={(v) => set('retries', v)} min={0} max={5} />
          </Field>
        </FormGrid>

        <FormGrid>
          <Field label="Page service" hint="Unreachable devices and down interfaces open alerts on this service">
            <Select
              value={form.serviceId}
              onChange={(e) => set('serviceId', e.target.value)}
              options={[{ value: '', label: 'No paging' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
            />
          </Field>
          <Field label="Severity">
            <Select value={form.severity} onChange={(e) => set('severity', e.target.value as Severity)} options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))} />
          </Field>
        </FormGrid>
        <Toggle
          checked={form.alertInterfaces}
          onChange={(v) => set('alertInterfaces', v)}
          label="Alert when an interface goes down"
          description="Only interfaces that are administratively up. Turn alerting off per interface on the device page."
        />
        <Field label="Tags" hint="Added to every device and interface metric">
          <KeyValueEditor value={form.tags} onChange={(v) => set('tags', v)} keyPlaceholder="site" valuePlaceholder="ams-1" />
        </Field>
      </form>
    </Modal>
  );
}

function TestResult({ result: r, profileName }: { result: DeviceTestResult; profileName: (id: string | null) => string | null }) {
  return (
    <div className={clsx('rounded-lg border px-3 py-2.5 text-xs', r.ok ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-rose-500/30 bg-rose-500/5')}>
      <div className="flex items-center gap-2">
        {r.ok ? <CircleCheck className="size-4 text-emerald-400" /> : <CircleX className="size-4 text-rose-400" />}
        <span className={clsx('font-medium', r.ok ? 'text-emerald-200' : 'text-rose-200')}>
          {r.ok ? `Connected in ${formatMs(r.latencyMs)}` : 'No SNMP response'}
        </span>
        {r.ok && r.sysName && <span className="text-zinc-300">{r.sysName}</span>}
      </div>
      {r.ok ? (
        <div className="mt-1.5 space-y-1 pl-6 text-zinc-400">
          <div>
            {[r.vendor, r.profile && `profile ${profileName(r.profile)}`, r.interfaces !== null && pluralize(r.interfaces, 'interface')].filter(Boolean).join(' · ')}
          </div>
          {r.sysDescr && <div className="line-clamp-2 font-mono text-[11px] text-zinc-500">{r.sysDescr}</div>}
        </div>
      ) : (
        <div className="mt-1.5 pl-6 text-zinc-400">
          {r.error}. Check the community string, and that the device's SNMP access list and any firewall let the location it is read from reach that port over UDP.
        </div>
      )}
    </div>
  );
}
