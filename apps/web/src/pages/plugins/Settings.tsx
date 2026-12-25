import { useQueryClient } from '@tanstack/react-query';
import { Info, KeyRound, Network, Plus, Save, Settings2, ShieldCheck, Store, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { DescriptionList, ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, TagInput, Toggle, useTagDraft } from '../../components/form';
import { Badge, Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan, useHosted } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import NotFound from '../NotFound';
import { pluginsApi, usePlugins, usePluginsConfig } from './api';
import { Callout, PluginsNav } from './parts';
import type { PluginsConfig, PluginsConfigResponse, RegistryRef, TrustedKey } from './types';

const CONFIG_KEY = ['plugins', 'config'] as const;
const REGISTRY_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PUBLIC_KEY_RE = /^ed25519:[A-Za-z0-9+/_-]+={0,2}$/;
const SAMPLE_URL = 'builtin:sample';

export function SettingsPage() {
  useDocumentTitle('Plugin settings');
  const isAdmin = useCan('admin');
  const installed = usePlugins();
  const q = usePluginsConfig(isAdmin);
  if (!isAdmin) return <NotFound />;
  return (
    <div>
      <PageHeader icon={<Settings2 />} title="Plugins" description="Which publishers you trust, where plugins may connect, and the registries the marketplace lists." />
      <PluginsNav installed={installed.data?.plugins.length} />
      {q.isLoading ? <LoadingState /> : q.error || !q.data ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : <SettingsBody data={q.data} />}
    </div>
  );
}

function useSaveConfig() {
  const qc = useQueryClient();
  return async (patch: Parameters<typeof pluginsApi.updateConfig>[0], done: string): Promise<boolean> => {
    try {
      const res = await pluginsApi.updateConfig(patch);
      qc.setQueryData<PluginsConfigResponse>(CONFIG_KEY, (prev) => (prev ? { ...prev, config: res.config } : prev));
      await qc.invalidateQueries({ queryKey: ['plugins'] });
      toast.success(done);
      return true;
    } catch (err) {
      toast.error('Could not save plugin settings', { description: errorMessage(err) });
      return false;
    }
  };
}

function SettingsBody({ data }: { data: PluginsConfigResponse }) {
  const hosted = useHosted();
  return (
    <div className="grid gap-4 xl:grid-cols-5">
      <div className="flex min-w-0 flex-col gap-4 xl:col-span-3">
        <SignaturesCard config={data.config} />
        <TrustedKeysCard keys={data.config.trustedKeys} />
        <RegistriesCard registries={data.registries} />
      </div>
      <div className="flex min-w-0 flex-col gap-4 xl:col-span-2">
        <PrivateHostsCard config={data.config} />
        <SectionCard title={hosted ? 'About plugins' : 'This server'} icon={<Info />}>
          <DescriptionList
            items={[
              ['Opsvorn version', <span className="font-mono">{data.opsvornVersion}</span>],
              [
                'Plugins',
                data.killSwitch ? (
                  <Badge tone="rose">{hosted ? 'Paused by Opsvorn' : 'Turned off (OPSVORN_PLUGINS_DISABLED)'}</Badge>
                ) : (
                  <Badge tone="emerald">Running</Badge>
                ),
              ],
              !hosted && ['Developer folder', data.devDir ? <span className="break-all font-mono text-xs">{data.devDir}</span> : <span className="text-zinc-500">Off</span>],
              ['Sandbox', 'One worker thread per plugin, with memory, time and call limits'],
            ]}
          />
          {data.killSwitch && (
            <Callout tone="warn" className="mt-3">
              {hosted
                ? 'No plugin code runs while plugins are paused, so plugin checks fail and plugin channels cannot deliver.'
                : 'No plugin code runs while the kill switch is on, so plugin checks fail and plugin channels cannot deliver. Restart the server without OPSVORN_PLUGINS_DISABLED to turn plugins back on.'}
            </Callout>
          )}
        </SectionCard>
      </div>
    </div>
  );
}

function SignaturesCard({ config }: { config: PluginsConfig }) {
  const save = useSaveConfig();
  const [busy, setBusy] = useState(false);
  const change = async (allowUnsigned: boolean) => {
    if (allowUnsigned) {
      const ok = await confirmDialog({
        title: 'Allow unsigned plugins?',
        message: 'Admins will be able to install packages that no trusted publisher signed. They still review the permissions first. Keep this off on production servers.',
        confirmLabel: 'Allow unsigned',
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    await save({ allowUnsigned }, allowUnsigned ? 'Unsigned plugins are allowed' : 'Only signed plugins can be installed');
    setBusy(false);
  };
  return (
    <SectionCard title="Signatures" icon={<ShieldCheck />} description="Every package is checked against its ed25519 signature and the file hashes it lists before it is installed.">
      <Toggle
        checked={config.allowUnsigned}
        disabled={busy}
        onChange={(v) => void change(v)}
        label="Allow unsigned plugins"
        description="Install packages with no signature, or signed by a publisher key that is not trusted. Tampered packages are always refused."
      />
    </SectionCard>
  );
}

function TrustedKeysCard({ keys }: { keys: TrustedKey[] }) {
  const save = useSaveConfig();
  const [name, setName] = useState('');
  const [publicKey, setPublicKey] = useState('');
  const [busy, setBusy] = useState(false);
  const trimmed = publicKey.trim();
  const keyError = trimmed && !PUBLIC_KEY_RE.test(trimmed) ? 'Paste the contents of the .pub file: ed25519:<base64>' : null;
  const asPatch = (list: TrustedKey[]) => list.map((k) => ({ name: k.name, publicKey: k.publicKey }));
  const add = async () => {
    setBusy(true);
    const ok = await save({ trustedKeys: [...asPatch(keys), { name: name.trim(), publicKey: trimmed }] }, `Trusted ${name.trim()}`);
    setBusy(false);
    if (ok) {
      setName('');
      setPublicKey('');
    }
  };
  const remove = async (key: TrustedKey) => {
    const ok = await confirmDialog({
      title: `Stop trusting ${key.name}?`,
      message: 'Installed plugins keep running. New versions signed by this key need an admin to trust the key again, or unsigned installs to be allowed.',
      confirmLabel: 'Remove key',
      danger: true,
    });
    if (ok) await save({ trustedKeys: asPatch(keys.filter((k) => k.id !== key.id)) }, `Removed ${key.name}`);
  };
  return (
    <SectionCard
      title="Trusted publishers"
      icon={<KeyRound />}
      description="Packages signed by these keys install as trusted. Keys trusted while reviewing an install are added here."
      bodyClassName="p-0"
    >
      {keys.length ? (
        <Table>
          <THead>
            <TH>Publisher</TH>
            <TH>Key id</TH>
            <TH>Public key</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {keys.map((k) => (
              <TR key={k.id} data-testid="plugin-trusted-key">
                <TD className="font-medium text-zinc-100">{k.name}</TD>
                <TD className="font-mono text-xs">{k.id}</TD>
                <TD className="max-w-[16rem] truncate font-mono text-xs text-zinc-500" title={k.publicKey}>
                  {k.publicKey}
                </TD>
                <TD className="text-right">
                  <IconButton label={`Remove ${k.name}`} onClick={() => void remove(k)}>
                    <Trash2 />
                  </IconButton>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <p className="px-4 pt-4 text-xs text-zinc-500">No trusted publishers yet. Installing a package signed by an unknown key asks you to trust that key, and adds it here.</p>
      )}
      <form
        className="grid gap-3 border-t border-zinc-800/80 p-4 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto] sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Field label="Publisher">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Corp" maxLength={120} data-testid="plugin-key-name" />
        </Field>
        <Field label="Public key" error={keyError}>
          <Input value={publicKey} onChange={(e) => setPublicKey(e.target.value)} placeholder="ed25519:MCowBQYDK2VwAyEA…" mono data-testid="plugin-key-value" />
        </Field>
        <Button type="submit" variant="secondary" icon={<Plus />} loading={busy} disabled={!name.trim() || !trimmed || !!keyError} data-testid="plugin-key-add">
          Trust key
        </Button>
      </form>
    </SectionCard>
  );
}

function PrivateHostsCard({ config }: { config: PluginsConfig }) {
  const typing = useTagDraft();
  const save = useSaveConfig();
  const [hosts, setHosts] = useState(config.privateHosts);
  const [busy, setBusy] = useState(false);
  useEffect(() => setHosts(config.privateHosts), [config.privateHosts]);
  const dirty = hosts.join('\n') !== config.privateHosts.join('\n');
  const submit = async () => {
    setBusy(true);
    await save({ privateHosts: hosts }, 'Saved private hosts');
    setBusy(false);
  };
  return (
    <SectionCard
      title="Private network access"
      icon={<Network />}
      description="Plugins cannot reach loopback, private or link-local addresses, even when their manifest allows the host, unless it is listed here."
    >
      <Field label="Allowed private hosts" hint="Host names or IP addresses, for example inventory.internal or 10.0.4.12. Plugins still need the host in their network permission.">
        <TagInput value={hosts} onChange={setHosts} placeholder="Add a host…" max={50} />
      </Field>
      <div className="mt-3 flex justify-end">
        <Button size="sm" icon={<Save />} disabled={!dirty && !typing} loading={busy} onClick={() => void submit()} data-testid="plugin-private-hosts-save">
          Save
        </Button>
      </div>
    </SectionCard>
  );
}

function registryError(r: RegistryRef, all: RegistryRef[]): string | null {
  if (!REGISTRY_ID_RE.test(r.id.trim())) return 'The id uses lowercase letters, digits and dashes';
  if (all.filter((o) => o.id.trim() === r.id.trim()).length > 1) return `The id ${r.id.trim()} is used twice`;
  if (!r.name.trim()) return 'Give the registry a name';
  const url = r.url.trim();
  if (url !== SAMPLE_URL && !/^https?:\/\/\S+$/.test(url)) return 'The URL must be http(s) and point at a registry.json';
  return null;
}

function RegistriesCard({ registries }: { registries: RegistryRef[] }) {
  const qc = useQueryClient();
  const [rows, setRows] = useState(registries);
  const [busy, setBusy] = useState(false);
  useEffect(() => setRows(registries), [registries]);
  const dirty = JSON.stringify(rows) !== JSON.stringify(registries);
  const errors = rows.map((r) => registryError(r, rows));
  const firstError = errors.find(Boolean) ?? null;
  const update = (i: number, patch: Partial<RegistryRef>) => setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const save = async () => {
    setBusy(true);
    try {
      const res = await pluginsApi.updateRegistries(rows.map((r) => ({ id: r.id.trim(), name: r.name.trim(), url: r.url.trim() })));
      qc.setQueryData<PluginsConfigResponse>(CONFIG_KEY, (prev) => (prev ? { ...prev, registries: res.registries } : prev));
      await qc.invalidateQueries({ queryKey: ['plugins', 'marketplace'] });
      toast.success('Saved registries', { href: '/plugins/marketplace' });
    } catch (err) {
      toast.error('Could not save registries', { description: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };
  const nextId = () => {
    for (let n = rows.length + 1; ; n++) if (!rows.some((r) => r.id === `registry-${n}`)) return `registry-${n}`;
  };
  return (
    <SectionCard
      title="Registries"
      icon={<Store />}
      description="The marketplace lists plugins from these registry.json files. opsvorn-plugin registry builds one from a folder of packages."
      actions={
        <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => setRows((prev) => [...prev, { id: nextId(), name: '', url: 'https://' }])} disabled={rows.length >= 20}>
          Add registry
        </Button>
      }
    >
      <div className="flex flex-col gap-2" data-testid="plugin-registries">
        {rows.map((r, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[minmax(0,9rem)_minmax(0,12rem)_minmax(0,1fr)_auto] sm:items-center">
            <Input value={r.id} onChange={(e) => update(i, { id: e.target.value })} placeholder="id" mono aria-label="Registry id" />
            <Input value={r.name} onChange={(e) => update(i, { name: e.target.value })} placeholder="Name" aria-label="Registry name" />
            <Input
              value={r.url}
              onChange={(e) => update(i, { url: e.target.value })}
              placeholder="https://plugins.example.com/registry.json"
              mono
              aria-label="Registry URL"
              disabled={r.url === SAMPLE_URL}
              title={r.url === SAMPLE_URL ? 'The example plugins bundled with Opsvorn' : undefined}
            />
            <IconButton label={`Remove ${r.name || r.id}`} onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}>
              <Trash2 />
            </IconButton>
          </div>
        ))}
        {!rows.length && <p className="text-xs text-zinc-500">No registries: the marketplace is empty, but plugins can still be installed from a file or URL.</p>}
      </div>
      {firstError && dirty && <p className="mt-3 text-xs text-rose-300">{firstError}</p>}
      <div className="mt-3 flex items-center justify-end gap-2">
        {dirty && (
          <Button size="sm" variant="ghost" onClick={() => setRows(registries)}>
            Discard
          </Button>
        )}
        <Button size="sm" icon={<Save />} disabled={!dirty || !!firstError} loading={busy} onClick={() => void save()} data-testid="plugin-registries-save">
          Save registries
        </Button>
      </div>
    </SectionCard>
  );
}
