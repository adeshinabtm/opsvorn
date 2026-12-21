import { clsx } from 'clsx';
import { Boxes, CircleCheck, CircleX, Network, Pencil, PlugZap, Plus, Save, ShieldCheck, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { CHAOS_ENVIRONMENTS, type ChaosEnvironment, type ChaosPolicy } from '@shared/chaos';
import { QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, NumberInput, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { chaosApi, useChaosOverview, useChaosPolicy, useClusters, useRoutes, useTargetOptions, type Cluster, type ClusterInput, type ProxyRoute, type RouteInput } from './api';
import { ChaosHeader } from './Experiments';

export function SetupPage() {
  useDocumentTitle('Chaos setup');
  return (
    <div>
      <ChaosHeader title="Chaos engineering" description="The safety switches, policy and connections that decide what chaos may touch." />
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1fr_420px]">
        <div className="flex min-w-0 flex-col gap-5">
          <RoutesCard />
          <ClustersCard />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <SafetyCard />
          <PolicyCard />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- safety switches

function SafetyCard() {
  const q = useChaosOverview();
  const g = q.data?.guardrails;
  const ks = q.data?.killSwitch;
  const rows: Array<{ label: string; on: boolean | undefined; env: string; text: string; danger?: boolean }> = [
    {
      label: 'Kill switch',
      on: ks?.engaged,
      env: 'VIGIL_CHAOS_DISABLED=1',
      text: ks?.source === 'env' ? 'Held on by the server environment.' : 'Engage it from the header to halt and roll back everything. The variable holds it on for good.',
      danger: true,
    },
    {
      label: 'Host faults on the Opsvorn server',
      on: g?.localHostFaults,
      env: 'VIGIL_CHAOS_ALLOW_LOCAL=1',
      text: 'CPU, memory, disk and process faults on the built-in location stress the server itself. Prefer a private-location runner.',
    },
    {
      label: 'Process kills',
      on: g?.processFaults,
      env: 'VIGIL_CHAOS_PROCESS_ALLOWLIST=name,…',
      text: 'Only these process names can be signalled on a host, never the runner itself, its parent or init. VIGIL_CHAOS_PROCESS_SCOPE=descendants narrows it to processes the runner started.',
    },
    {
      label: 'EC2 terminate',
      on: g?.cloudTerminate,
      env: 'VIGIL_CHAOS_ALLOW_TERMINATE=1',
      text: 'Stop and reboot are always available. Terminate cannot be undone, so it stays off unless the server sets this.',
    },
    {
      label: 'Cloud provider API',
      on: g?.cloudApi,
      env: 'AWS integration',
      text: 'Bound when the AWS integration is installed. EC2 and FIS faults then use a connected AWS account.',
    },
  ];
  return (
    <SectionCard title="Safety switches" icon={<ShieldCheck />} description="Set on the server (and on each runner host). Restart to apply.">
      <ul className="flex flex-col gap-3">
        {rows.map((r) => (
          <li key={r.label} className="flex gap-3">
            <span className="mt-0.5">
              {r.on === undefined ? (
                <span className="block size-4 rounded-full bg-zinc-800" />
              ) : r.on ? (
                <CircleCheck className={clsx('size-4', r.danger ? 'text-rose-400' : 'text-emerald-400')} />
              ) : (
                <CircleX className="size-4 text-zinc-600" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium text-zinc-200">{r.label}</span>
                {r.on !== undefined && <Badge tone={r.on ? (r.danger ? 'rose' : 'emerald') : 'neutral'}>{r.danger ? (r.on ? 'engaged' : 'off') : r.on ? 'allowed' : 'off'}</Badge>}
              </div>
              <code className="mt-0.5 block font-mono text-[11px] text-accent-300">{r.env}</code>
              <p className="mt-0.5 text-xs text-zinc-500">{r.text}</p>
            </div>
          </li>
        ))}
        <li className="border-t border-zinc-800/70 pt-3 text-xs text-zinc-500">
          Disk fill writes under <code className="font-mono text-accent-300">VIGIL_CHAOS_DISK_DIR</code> (default: the temp directory) and always leaves 5% free. Every fault has a hard duration and is reverted
          by the runner's lease if Opsvorn stops hearing from it.
        </li>
      </ul>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- policy

function PolicyCard() {
  const q = useChaosPolicy();
  const isAdmin = useCan('admin');
  const [draft, setDraft] = useState<ChaosPolicy | null>(null);
  useEffect(() => {
    if (q.data) setDraft(q.data);
  }, [q.data]);
  const save = useAction(() => chaosApi.setPolicy(draft!), { invalidate: [['chaos']], success: 'Chaos policy saved' });
  const dirty = Boolean(draft && q.data && JSON.stringify(draft) !== JSON.stringify(q.data));
  const toggle = (list: ChaosEnvironment[], env: ChaosEnvironment, on: boolean) => (on ? [...new Set([...list, env])] : list.filter((e) => e !== env));
  return (
    <SectionCard
      title="Policy"
      icon={<SlidersHorizontal />}
      description="Applies to every experiment, including scheduled and game day runs."
      actions={
        isAdmin && (
          <Button size="sm" variant="primary" icon={<Save />} disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        )
      }
    >
      <QueryState query={q}>
        {() =>
          draft && (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-[1fr_auto_auto] items-center gap-x-6 gap-y-2 text-[13px]">
                <span className="text-xs font-medium text-zinc-500">Environment</span>
                <span className="text-xs font-medium text-zinc-500">Allowed</span>
                <span className="text-xs font-medium text-zinc-500">Needs approval</span>
                {CHAOS_ENVIRONMENTS.map((env) => (
                  <div key={env} className="contents">
                    <span className="capitalize text-zinc-200">{env}</span>
                    <Checkbox
                      ariaLabel={`Allow ${env}`}
                      disabled={!isAdmin}
                      checked={draft.allowedEnvironments.includes(env)}
                      onChange={(v) => setDraft({ ...draft, allowedEnvironments: toggle(draft.allowedEnvironments, env, v) })}
                    />
                    <Checkbox
                      ariaLabel={`Require approval in ${env}`}
                      disabled={!isAdmin}
                      checked={draft.approvalEnvironments.includes(env)}
                      onChange={(v) => setDraft({ ...draft, approvalEnvironments: toggle(draft.approvalEnvironments, env, v) })}
                    />
                  </div>
                ))}
              </div>
              <Field label="Longest run" hint="Fault injection plus observation. Longer experiments are refused.">
                <NumberInput value={draft.maxDurationMinutes} min={1} max={1440} suffix="min" disabled={!isAdmin} onChange={(v) => setDraft({ ...draft, maxDurationMinutes: v ?? 60 })} />
              </Field>
              <p className="text-xs text-zinc-500">An approval covers one version of an experiment; editing it needs a new approval. Nobody but an admin can approve their own change.</p>
            </div>
          )
        }
      </QueryState>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- proxy routes

function RoutesCard() {
  const q = useRoutes();
  const isAdmin = useCan('admin');
  const [editing, setEditing] = useState<ProxyRoute | 'new' | null>(null);
  const remove = useAction((id: string) => chaosApi.deleteRoute(id), { invalidate: [['chaos']], success: 'Route deleted' });
  return (
    <SectionCard
      title="Fault-injection proxy routes"
      icon={<Network />}
      description="Point a client at the listener and Opsvorn passes traffic to the upstream untouched, until an experiment adds latency, errors, drops or a blackhole."
      actions={
        isAdmin && (
          <Button size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
            Add route
          </Button>
        )
      }
      bodyClassName="p-0"
    >
      <RouteModal route={editing} onClose={() => setEditing(null)} />
      <QueryState query={q}>
        {(routes) =>
          routes.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-zinc-500">No routes yet. Add one in front of a service (HTTP) or a database or cache (TCP) to test network faults.</div>
          ) : (
            <Table>
              <THead>
                <TH>Route</TH>
                <TH>Listen → upstream</TH>
                <TH>Status</TH>
                {isAdmin && <TH className="w-20" />}
              </THead>
              <tbody>
                {routes.map((r) => (
                  <TR key={r.id}>
                    <TD>
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-zinc-100">{r.name}</span>
                        <Badge tone="slate">{r.protocol}</Badge>
                      </div>
                      <div className="text-[11px] text-zinc-500">{r.builtin ? 'Opsvorn server' : `Runner at ${r.locationId}`}</div>
                    </TD>
                    <TD className="font-mono text-[11px] text-zinc-300">
                      {r.listenHost}:{r.listenPort} <span className="text-zinc-600">→</span> {r.upstream}
                    </TD>
                    <TD>
                      <RouteStatus r={r} />
                    </TD>
                    {isAdmin && (
                      <TD>
                        <div className="flex justify-end gap-1">
                          <IconButton label="Edit route" size="sm" onClick={() => setEditing(r)}>
                            <Pencil />
                          </IconButton>
                          <IconButton
                            label="Delete route"
                            size="sm"
                            onClick={async () => {
                              if (await confirmDialog({ title: `Delete route “${r.name}”?`, message: 'Clients pointed at its listener lose their connection.', confirmLabel: 'Delete', danger: true }))
                                remove.mutate(r.id);
                            }}
                          >
                            <Trash2 />
                          </IconButton>
                        </div>
                      </TD>
                    )}
                  </TR>
                ))}
              </tbody>
            </Table>
          )
        }
      </QueryState>
    </SectionCard>
  );
}

function RouteStatus({ r }: { r: ProxyRoute }) {
  if (!r.enabled) return <Badge tone="neutral">disabled</Badge>;
  if (!r.status) return <Badge tone="neutral">{r.builtin ? 'starting' : 'on the runner'}</Badge>;
  if (r.status.error)
    return (
      <Badge tone="rose">
        <span title={r.status.error}>error</span>
      </Badge>
    );
  return (
    <div className="flex flex-wrap gap-1">
      <Badge tone={r.status.listening ? 'emerald' : 'amber'}>{r.status.listening ? 'listening' : 'not listening'}</Badge>
      {r.status.activeFaults > 0 && <Badge tone="rose">{r.status.activeFaults} fault(s) active</Badge>}
    </div>
  );
}

function RouteModal({ route, onClose }: { route: ProxyRoute | 'new' | null; onClose: () => void }) {
  const opts = useTargetOptions();
  const services = useServices();
  const existing = route && route !== 'new' ? route : null;
  const [form, setForm] = useState<RouteInput>({ name: '', protocol: 'http', locationId: '', listenHost: '127.0.0.1', listenPort: 18080, upstream: '', serviceId: null, enabled: true });
  useEffect(() => {
    if (!route) return;
    const builtin = opts.data?.locations.find((l) => l.builtin)?.id ?? '';
    setForm(
      existing
        ? {
            name: existing.name,
            protocol: existing.protocol,
            locationId: existing.locationId,
            listenHost: existing.listenHost,
            listenPort: existing.listenPort,
            upstream: existing.upstream,
            serviceId: existing.serviceId,
            enabled: existing.enabled,
          }
        : { name: '', protocol: 'http', locationId: builtin, listenHost: '127.0.0.1', listenPort: 18080, upstream: '', serviceId: null, enabled: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, opts.data]);
  const save = useAction(() => (existing ? chaosApi.updateRoute(existing.id, form) : chaosApi.createRoute(form)), {
    invalidate: [['chaos']],
    success: existing ? 'Route saved' : 'Route added',
    onSuccess: onClose,
  });
  const problem = !form.name.trim() ? 'Name the route.' : !form.locationId ? 'Pick where it listens.' : !form.upstream.trim() ? 'Enter the upstream.' : null;
  return (
    <Modal
      open={Boolean(route)}
      onClose={onClose}
      title={existing ? 'Edit proxy route' : 'Add a proxy route'}
      icon={<Network />}
      size="lg"
      footer={
        <>
          <span className="mr-auto text-xs text-amber-300">{problem}</span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={Boolean(problem)} loading={save.isPending} onClick={() => save.mutate()}>
            {existing ? 'Save' : 'Add route'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Name" required>
            <Input autoFocus value={form.name} placeholder="checkout-api" onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Protocol">
            <Select
              value={form.protocol}
              onChange={(e) => setForm({ ...form, protocol: e.target.value as RouteInput['protocol'] })}
              options={[
                { value: 'http', label: 'HTTP (latency, errors, aborts by path, method or header)' },
                { value: 'tcp', label: 'TCP (latency, drops, blackhole, bandwidth)' },
              ]}
            />
          </Field>
        </FormGrid>
        <FormGrid cols={3}>
          <Field label="Runs on" required>
            <Select
              value={form.locationId}
              placeholder="Choose a location"
              onChange={(e) => setForm({ ...form, locationId: e.target.value })}
              options={(opts.data?.locations ?? []).map((l) => ({ value: l.id, label: `${l.name}${l.builtin ? ' (Opsvorn server)' : l.online ? '' : ' (offline)'}` }))}
            />
          </Field>
          <Field label="Listen host" hint="127.0.0.1 keeps it local.">
            <Input mono value={form.listenHost} onChange={(e) => setForm({ ...form, listenHost: e.target.value })} />
          </Field>
          <Field label="Listen port">
            <NumberInput value={form.listenPort} min={1} max={65535} onChange={(v) => setForm({ ...form, listenPort: v ?? 18080 })} />
          </Field>
        </FormGrid>
        <Field label="Upstream" required hint={form.protocol === 'http' ? 'A URL such as http://127.0.0.1:8080' : 'host:port such as 127.0.0.1:6379'}>
          <Input mono value={form.upstream} placeholder={form.protocol === 'http' ? 'http://127.0.0.1:8080' : '127.0.0.1:6379'} onChange={(e) => setForm({ ...form, upstream: e.target.value })} />
        </Field>
        <FormGrid>
          <Field label="Service" hint="Links the route's experiments to the service score.">
            <Select
              value={form.serviceId ?? ''}
              onChange={(e) => setForm({ ...form, serviceId: e.target.value || null })}
              options={[{ value: '', label: 'None' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
            />
          </Field>
          <div className="pt-6">
            <Toggle checked={form.enabled} onChange={(enabled) => setForm({ ...form, enabled })} label="Listening" />
          </div>
        </FormGrid>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- clusters

function ClustersCard() {
  const q = useClusters();
  const isAdmin = useCan('admin');
  const [editing, setEditing] = useState<Cluster | 'new' | null>(null);
  const [tests, setTests] = useState<Record<string, { ok: boolean; version: string | null; error: string | null }>>({});
  const test = useAction((id: string) => chaosApi.testCluster(id), {
    invalidate: [['chaos', 'clusters']],
    silent: true,
    onSuccess: (r, id) => setTests((t) => ({ ...t, [id]: r })),
  });
  const remove = useAction((id: string) => chaosApi.deleteCluster(id), { invalidate: [['chaos']], success: 'Cluster removed' });
  return (
    <SectionCard
      title="Kubernetes clusters"
      icon={<Boxes />}
      description="Pod deletes, deployment scale-downs and rollout restarts go through the Kubernetes API, only in the namespaces listed here."
      actions={
        isAdmin && (
          <Button size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
            Add cluster
          </Button>
        )
      }
      bodyClassName="p-0"
    >
      <ClusterModal cluster={editing} onClose={() => setEditing(null)} />
      <QueryState query={q}>
        {(clusters) =>
          clusters.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-zinc-500">No clusters connected. Add one with a service account token scoped to the namespaces chaos may touch.</div>
          ) : (
            <Table>
              <THead>
                <TH>Cluster</TH>
                <TH>Namespaces</TH>
                <TH>Connection</TH>
                {isAdmin && <TH className="w-28" />}
              </THead>
              <tbody>
                {clusters.map((c) => {
                  const t = tests[c.id];
                  const error = t ? t.error : c.lastError;
                  return (
                    <TR key={c.id}>
                      <TD>
                        <div className="text-[13px] font-medium text-zinc-100">{c.name}</div>
                        <div className="font-mono text-[11px] text-zinc-500">{c.apiUrl}</div>
                      </TD>
                      <TD>
                        <div className="flex flex-wrap gap-1">
                          {c.namespaces.map((n) => (
                            <Badge key={n} tone="slate">
                              {n}
                            </Badge>
                          ))}
                        </div>
                      </TD>
                      <TD className="text-xs">
                        {!c.lastCheckedAt && !t ? (
                          <span className="text-zinc-500">Not tested</span>
                        ) : error ? (
                          <span className="text-rose-300" title={error}>
                            {error.length > 60 ? `${error.slice(0, 60)}…` : error}
                          </span>
                        ) : (
                          <span className="text-emerald-300">
                            OK{t?.version ? ` · ${t.version}` : ''}
                            {c.lastCheckedAt && (
                              <span className="text-zinc-500">
                                {' '}
                                · <RelativeTime value={c.lastCheckedAt} />
                              </span>
                            )}
                          </span>
                        )}
                      </TD>
                      {isAdmin && (
                        <TD>
                          <div className="flex justify-end gap-1">
                            <IconButton label="Test connection" size="sm" disabled={test.isPending && test.variables === c.id} onClick={() => test.mutate(c.id)}>
                              <PlugZap />
                            </IconButton>
                            <IconButton label="Edit cluster" size="sm" onClick={() => setEditing(c)}>
                              <Pencil />
                            </IconButton>
                            <IconButton
                              label="Remove cluster"
                              size="sm"
                              onClick={async () => {
                                if (await confirmDialog({ title: `Remove “${c.name}”?`, message: 'Experiments that target it will fail their dry run until it is re-added.', confirmLabel: 'Remove', danger: true }))
                                  remove.mutate(c.id);
                              }}
                            >
                              <Trash2 />
                            </IconButton>
                          </div>
                        </TD>
                      )}
                    </TR>
                  );
                })}
              </tbody>
            </Table>
          )
        }
      </QueryState>
    </SectionCard>
  );
}

function ClusterModal({ cluster, onClose }: { cluster: Cluster | 'new' | null; onClose: () => void }) {
  const existing = cluster && cluster !== 'new' ? cluster : null;
  const [form, setForm] = useState<ClusterInput>({ name: '', apiUrl: '', token: '', caCert: null, insecureSkipTlsVerify: false, namespaces: [] });
  useEffect(() => {
    if (!cluster) return;
    setForm(
      existing
        ? { name: existing.name, apiUrl: existing.apiUrl, token: '', caCert: null, insecureSkipTlsVerify: existing.insecureSkipTlsVerify, namespaces: existing.namespaces }
        : { name: '', apiUrl: '', token: '', caCert: null, insecureSkipTlsVerify: false, namespaces: [] },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cluster]);
  const save = useAction(
    () => {
      if (!existing) return chaosApi.createCluster(form);
      const { token, caCert, ...rest } = form;
      // Blank secrets keep the stored ones.
      return chaosApi.updateCluster(existing.id, { ...rest, ...(token ? { token } : {}), ...(caCert ? { caCert } : {}) });
    },
    { invalidate: [['chaos']], success: existing ? 'Cluster saved' : 'Cluster added', onSuccess: onClose },
  );
  const problem = !form.name.trim()
    ? 'Name the cluster.'
    : !/^https?:\/\//.test(form.apiUrl.trim())
      ? 'Enter the API server URL.'
      : !existing && !form.token?.trim()
        ? 'Paste a service account token.'
        : !form.namespaces.length
          ? 'List the namespaces chaos may touch.'
          : null;
  return (
    <Modal
      open={Boolean(cluster)}
      onClose={onClose}
      title={existing ? 'Edit Kubernetes cluster' : 'Connect a Kubernetes cluster'}
      icon={<Boxes />}
      size="lg"
      footer={
        <>
          <span className="mr-auto text-xs text-amber-300">{problem}</span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={Boolean(problem)} loading={save.isPending} onClick={() => save.mutate()}>
            {existing ? 'Save' : 'Connect'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Name" required>
            <Input autoFocus value={form.name} placeholder="prod-eu-1" onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="API server" required>
            <Input mono value={form.apiUrl} placeholder="https://10.0.0.1:6443" onChange={(e) => setForm({ ...form, apiUrl: e.target.value })} />
          </Field>
        </FormGrid>
        <Field label="Service account token" required={!existing} hint={existing ? 'Leave blank to keep the stored token. Stored encrypted.' : 'Stored encrypted; never shown again.'}>
          <Input mono type="password" autoComplete="off" value={form.token ?? ''} onChange={(e) => setForm({ ...form, token: e.target.value })} />
        </Field>
        <Field label="Namespaces chaos may touch" required hint="kube-system and other system namespaces are always refused.">
          <TagInput value={form.namespaces} onChange={(namespaces) => setForm({ ...form, namespaces })} placeholder="payments" />
        </Field>
        <Field label="CA certificate" hint={existing?.hasCaCert ? 'A CA certificate is stored; paste a new one to replace it.' : 'PEM, if the API server uses a private CA.'}>
          <Textarea mono rows={3} value={form.caCert ?? ''} placeholder="-----BEGIN CERTIFICATE-----" onChange={(e) => setForm({ ...form, caCert: e.target.value || null })} />
        </Field>
        <Toggle
          checked={form.insecureSkipTlsVerify}
          onChange={(insecureSkipTlsVerify) => setForm({ ...form, insecureSkipTlsVerify })}
          label="Skip TLS verification"
          description="Only for local test clusters."
        />
        <p className="text-xs text-zinc-500">
          The token needs, in the listed namespaces: pods <code className="font-mono">list delete</code>, deployments <code className="font-mono">list patch</code> and deployments/scale{' '}
          <code className="font-mono">get patch</code>. docs/chaos.md has a ready-made Role.
        </p>
      </div>
    </Modal>
  );
}
