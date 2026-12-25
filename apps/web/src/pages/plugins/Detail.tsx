import { clsx } from 'clsx';
import {
  Activity,
  ArrowLeftRight,
  Bell,
  Boxes,
  Database,
  ExternalLink,
  FileCheck2,
  History,
  KeyRound,
  LayoutPanelLeft,
  PlugZap,
  Plus,
  Power,
  RotateCcw,
  ScrollText,
  Settings2,
  Trash2,
  Zap,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { DescriptionList, ErrorState, LoadingState, PageHeader, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, MultiSelect, Select } from '../../components/form';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan, useHosted } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime, formatMs, formatNumber, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import NotFound from '../NotFound';
import { Markdown } from '../incidents/markdown';
import { useTeams } from '../users/api';
import { pluginsApi, PLUGIN_KEYS, useInvalidatePlugins, usePlugin } from './api';
import { LogsTab, UsageTab } from './Activity';
import { fromFormValues, SchemaFields, toFormValues, validateFields } from './fields';
import { PanelsTab } from './PanelFrame';
import { Callout, ContributionList, PermissionList, SignatureBadge, sourceText, StatusBadge } from './parts';
import { ActionsTab, ChecksTab, DataTab } from './Tools';
import { AUTO_UPDATE, type AutoUpdate, type PluginDetail, type PluginVersion } from './types';

type TabKey = 'overview' | 'settings' | 'data' | 'checks' | 'actions' | 'panels' | 'logs' | 'usage' | 'versions';

export function DetailPage() {
  const { id = '', tab: rawTab } = useParams();
  const q = usePlugin(id);
  useDocumentTitle(q.data ? `${q.data.name} · Plugins` : 'Plugin');
  if (q.isLoading) return <LoadingState label="Loading plugin…" />;
  if (q.error) {
    if (q.error instanceof ApiError && q.error.status === 404) return <NotFound />;
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (!q.data) return null;
  return <PluginView p={q.data} tab={rawTab} />;
}

function PluginView({ p, tab: rawTab }: { p: PluginDetail; tab: string | undefined }) {
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const invalidate = useInvalidatePlugins();
  const [busy, setBusy] = useState<string | null>(null);

  const tabs: Array<{ value: TabKey; label: string; icon: ReactNode; count?: number | null }> = [
    { value: 'overview', label: 'Overview', icon: <PlugZap /> },
    { value: 'settings', label: 'Settings', icon: <Settings2 />, count: p.settings.fields.length + p.secrets.length || null },
  ];
  if (p.datasources.length) tabs.push({ value: 'data', label: 'Data sources', icon: <Database />, count: p.datasources.length });
  if (p.checks.length && isAdmin) tabs.push({ value: 'checks', label: 'Check types', icon: <FileCheck2 />, count: p.checks.length });
  if (p.actions.length && isAdmin) tabs.push({ value: 'actions', label: 'Actions', icon: <Zap />, count: p.actions.length });
  if (p.panels.length) tabs.push({ value: 'panels', label: 'Panels', icon: <LayoutPanelLeft />, count: p.panels.length });
  if (isAdmin) tabs.push({ value: 'logs', label: 'Logs', icon: <ScrollText /> });
  tabs.push({ value: 'usage', label: 'Usage', icon: <Activity /> }, { value: 'versions', label: 'Versions', icon: <History />, count: p.versions.length });
  const tab: TabKey = tabs.some((t) => t.value === rawTab) ? (rawTab as TabKey) : 'overview';
  const go = (t: TabKey) => navigate(t === 'overview' ? `/plugins/${p.id}` : `/plugins/${p.id}/${t}`);

  const run = async (key: string, fn: () => Promise<unknown>, success?: string) => {
    setBusy(key);
    try {
      await fn();
      await invalidate();
      if (success) toast.success(success);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const uninstall = async () => {
    const ok = await confirmDialog({
      title: `Uninstall ${p.name}?`,
      message: 'Its sandbox stops and its check types, notifiers, data sources, panels, actions and packs are removed. Settings, secrets and stored data are deleted.',
      confirmLabel: 'Uninstall',
      danger: true,
    });
    if (!ok) return;
    setBusy('uninstall');
    try {
      try {
        await pluginsApi.uninstall(p.id);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) throw err;
        const force = await confirmDialog({
          title: `${p.name} is in use`,
          message: `${err.message}. Monitors that use it will report down and channels will fail to send until you change them.`,
          confirmLabel: 'Uninstall anyway',
          danger: true,
          typeToConfirm: p.id,
        });
        if (!force) return;
        await pluginsApi.uninstall(p.id, true);
      }
      await invalidate();
      toast.success(`Uninstalled ${p.name}`);
      navigate('/plugins');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <PageHeader
        back={{ to: '/plugins', label: 'Plugins' }}
        icon={p.icon ? <img src={p.icon} alt="" className="size-full rounded-lg object-contain p-1" /> : <PlugZap />}
        title={p.name}
        description={p.description}
        meta={
          <>
            <span className="font-mono text-zinc-400">{p.version}</span>
            <StatusBadge status={p.status} title={p.statusText} />
            <SignatureBadge signature={p.signature} />
            <span>{p.author ? `by ${p.author}` : p.id}</span>
            <span>·</span>
            <span>{sourceText(p.source)}</span>
          </>
        }
        actions={
          isAdmin && (
            <>
              {p.enabled && (
                <Button variant="ghost" icon={<RotateCcw />} loading={busy === 'restart'} onClick={() => void run('restart', () => pluginsApi.restart(p.id), `Restarted ${p.name}`)} data-testid="plugin-restart">
                  Restart
                </Button>
              )}
              <Button
                variant={p.enabled ? 'secondary' : 'primary'}
                icon={<Power />}
                loading={busy === 'toggle'}
                onClick={() => void run('toggle', () => pluginsApi.update(p.id, { enabled: !p.enabled }), p.enabled ? `Disabled ${p.name}` : `Enabled ${p.name}`)}
                data-testid="plugin-toggle"
              >
                {p.enabled ? 'Disable' : 'Enable'}
              </Button>
              <Button variant="danger" icon={<Trash2 />} loading={busy === 'uninstall'} onClick={() => void uninstall()} data-testid="plugin-uninstall">
                Uninstall
              </Button>
            </>
          )
        }
      />
      <Tabs className="mb-5" tabs={tabs} value={tab} onChange={go} />
      {tab === 'overview' && <OverviewTab p={p} onTab={go} />}
      {tab === 'settings' && <SettingsTab p={p} />}
      {tab === 'data' && <DataTab p={p} />}
      {tab === 'checks' && <ChecksTab p={p} />}
      {tab === 'actions' && <ActionsTab p={p} />}
      {tab === 'panels' && <PanelsTab p={p} />}
      {tab === 'logs' && <LogsTab p={p} />}
      {tab === 'usage' && <UsageTab p={p} />}
      {tab === 'versions' && <VersionsTab p={p} />}
    </div>
  );
}

function OverviewTab({ p, onTab }: { p: PluginDetail; onTab: (t: TabKey) => void }) {
  const isAdmin = useCan('admin');
  const hosted = useHosted();
  const sb = p.sandbox;
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <div className="flex flex-col gap-4 lg:col-span-2">
        {p.status === 'killswitch' && (
          <Callout tone="error" title={hosted ? 'Opsvorn has paused plugins' : 'The plugin kill switch is on'}>
            {hosted ? 'No plugin code runs at the moment.' : 'No plugin code runs on this server while OPSVORN_PLUGINS_DISABLED is set.'}
          </Callout>
        )}
        {!p.compatible && (
          <Callout tone="error" title="Not compatible with this version of Opsvorn">
            {p.name} {p.version} needs Opsvorn {p.opsvorn}. Roll back to a compatible version or install an update.
          </Callout>
        )}
        {p.loadError && (
          <Callout tone="error" title="The plugin failed to load" testId="plugin-load-error">
            {p.loadError}
          </Callout>
        )}
        {p.lastError && p.lastError !== p.loadError && (
          <Callout tone="error" title={`Last error${p.lastErrorAt ? ` · ${relativeTime(p.lastErrorAt)}` : ''}`} testId="plugin-last-error">
            {p.lastError}
          </Callout>
        )}
        {p.needsConfig && (
          <Callout
            tone="warn"
            title="Finish setting up this plugin"
            action={
              isAdmin && (
                <Button size="sm" onClick={() => onTab('settings')}>
                  Open settings
                </Button>
              )
            }
          >
            {p.needsConfig}
          </Callout>
        )}
        <SectionCard
          title="What it adds"
          icon={<Boxes />}
          description="Everything this plugin contributes to Opsvorn. Each item appears where it belongs: monitors, channels, dashboards and workflows."
          actions={
            p.checks.length > 0 &&
            p.enabled && (
              <ButtonLink to="/monitors/new?type=plugin" size="sm" icon={<Plus />}>
                New monitor
              </ButtonLink>
            )
          }
        >
          <ContributionList lines={p.contributions} />
          {p.notifiers.length > 0 && p.enabled && (
            <p className="mt-3 text-xs text-zinc-500">
              <Bell className="mr-1 inline size-3.5 align-[-2px]" />
              Notifiers appear in{' '}
              <Link to="/channels" className="text-accent-300 hover:underline">
                Channels
              </Link>{' '}
              under Plugins.
            </p>
          )}
          {p.packs.length > 0 && <p className="mt-2 text-xs text-zinc-500">Installed packs: {p.packs.join(', ')}</p>}
        </SectionCard>
        {p.readme ? (
          <SectionCard title="README" icon={<ScrollText />}>
            <Markdown source={p.readme} className="max-w-none" />
          </SectionCard>
        ) : null}
      </div>
      <div className="flex flex-col gap-4">
        <SectionCard title="Permissions" icon={<KeyRound />} description="What the sandbox allows. Anything else is refused.">
          <PermissionList lines={p.permissions} />
        </SectionCard>
        <SectionCard title="Details" icon={<PlugZap />}>
          <DescriptionList
            className="text-xs"
            items={[
              ['ID', <span className="font-mono">{p.id}</span>],
              ['Version', <span className="font-mono">{p.version}</span>],
              p.author && ['Author', p.author],
              typeof p.manifest.license === 'string' && ['License', p.manifest.license],
              p.homepage && [
                'Homepage',
                <a href={p.homepage} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent-300 hover:underline">
                  {hostOf(p.homepage)} <ExternalLink className="size-3" />
                </a>,
              ],
              ['Source', sourceText(p.source)],
              ['Needs Opsvorn', <span className="font-mono">{p.opsvorn}</span>],
              p.categories.length > 0 && ['Categories', p.categories.join(', ')],
              ['Installed', formatDateTime(p.installedAt)],
              ['Updated', relativeTime(p.updatedAt)],
              ['Calls · 24h', `${formatNumber(p.usage24h.calls)}${p.usage24h.errors ? ` (${formatNumber(p.usage24h.errors)} failed)` : ''}${p.usage24h.calls ? ` · avg ${formatMs(p.usage24h.avgMs)}` : ''}`],
            ]}
          />
        </SectionCard>
        <SectionCard title="Sandbox" icon={<Activity />} description="A worker thread with a memory cap; it starts on first use and stops when idle.">
          {sb ? (
            <DescriptionList
              className="text-xs"
              items={[
                ['State', <Badge tone={sb.state === 'ready' ? 'emerald' : sb.state === 'backoff' ? 'amber' : 'neutral'}>{sb.state}</Badge>],
                sb.startedAt !== null && ['Started', relativeTime(sb.startedAt)],
                ['Restarts', String(sb.restarts)],
                ['Crashes', <span className={clsx(sb.crashes > 0 && 'text-rose-300')}>{sb.crashes}</span>],
                ['In flight', String(sb.inFlight)],
                sb.retryAt !== null && ['Retry', relativeTime(sb.retryAt)],
                sb.lastError && ['Last error', <span className="text-rose-300">{sb.lastError}</span>],
              ]}
            />
          ) : (
            <p className="text-xs text-zinc-500">{p.enabled ? 'Not running. It starts the first time something uses the plugin.' : 'The plugin is disabled.'}</p>
          )}
        </SectionCard>
        <UsedByCard p={p} />
        {isAdmin && <AccessCard p={p} />}
      </div>
    </div>
  );
}

function UsedByCard({ p }: { p: PluginDetail }) {
  const { monitors, channels } = p.usedBy;
  return (
    <SectionCard title="Used by" icon={<ArrowLeftRight />}>
      {!monitors.length && !channels.length ? (
        <p className="text-xs text-zinc-500">No monitors or channels use this plugin yet.</p>
      ) : (
        <ul className="flex flex-col gap-1.5 text-[13px]">
          {monitors.map((m) => (
            <li key={m.id} className="flex items-center gap-2">
              <FileCheck2 className="size-3.5 text-zinc-500" />
              <Link to={`/monitors/${m.id}`} className="truncate text-zinc-200 hover:text-accent-200">
                {m.name}
              </Link>
            </li>
          ))}
          {channels.map((c) => (
            <li key={c.id} className="flex items-center gap-2">
              <Bell className="size-3.5 text-zinc-500" />
              <Link to={`/channels?channel=${c.id}`} className="truncate text-zinc-200 hover:text-accent-200">
                {c.name}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function AccessCard({ p }: { p: PluginDetail }) {
  const teams = useTeams();
  const save = useAction((patch: { autoUpdate?: AutoUpdate; teams?: string[] }) => pluginsApi.update(p.id, patch), { invalidate: PLUGIN_KEYS, success: 'Saved' });
  const registry = p.source.kind === 'registry';
  return (
    <SectionCard title="Updates and access" icon={<Settings2 />}>
      <div className="flex flex-col gap-4">
        <Field label="Automatic updates" hint={registry ? 'Installs newer registry versions within this range when they ask for no new permissions.' : 'Only plugins installed from a registry update automatically.'}>
          <Select
            value={p.autoUpdate}
            disabled={!registry || save.isPending}
            onChange={(e) => save.mutate({ autoUpdate: e.target.value as AutoUpdate })}
            options={AUTO_UPDATE.map((a) => ({ value: a, label: { off: 'Off', patch: 'Patch releases', minor: 'Minor and patch releases', major: 'Every release' }[a] }))}
            data-testid="plugin-autoupdate"
          />
        </Field>
        <Field label="Teams" hint="Who sees its check types, notifiers, data sources and panels. Empty means everyone.">
          <MultiSelect
            value={p.teams}
            onChange={(v) => save.mutate({ teams: v })}
            placeholder={teams.isLoading ? 'Loading teams…' : 'Everyone'}
            emptyText="No teams yet"
            options={(teams.data ?? []).map((t) => ({ value: t.handle, label: t.name, hint: `team:${t.handle}` }))}
          />
        </Field>
      </div>
    </SectionCard>
  );
}

function SettingsTab({ p }: { p: PluginDetail }) {
  const isAdmin = useCan('admin');
  const fields = p.settings.fields;
  const [values, setValues] = useState(() => toFormValues(fields, p.settings.values));
  const [error, setError] = useState<string | null>(null);
  const invalidate = useInvalidatePlugins();
  const save = useAction((v: Record<string, unknown>) => pluginsApi.saveSettings(p.id, v), {
    success: 'Settings saved',
    onSuccess: (d) => {
      setValues(toFormValues(d.settings.fields, d.settings.values));
      void invalidate();
    },
    onError: (err) => setError(errorMessage(err)),
    silent: true,
  });
  const submit = () => {
    const missing = validateFields(fields, values);
    setError(missing);
    if (!missing) save.mutate(fromFormValues(fields, values));
  };
  return (
    <div className="grid items-start gap-4 lg:grid-cols-3">
      <SectionCard
        className="lg:col-span-2"
        title="Settings"
        icon={<Settings2 />}
        description="Passed to the plugin as ctx.settings. Secret fields are encrypted at rest and never shown again."
        actions={
          isAdmin &&
          fields.length > 0 && (
            <Button size="sm" onClick={submit} loading={save.isPending} data-testid="plugin-settings-save">
              Save settings
            </Button>
          )
        }
      >
        <fieldset disabled={!isAdmin} className="flex flex-col gap-4">
          <SchemaFields fields={fields} value={values} onChange={setValues} editing empty="This plugin has no settings." />
          {error && (
            <Callout tone="error" testId="plugin-settings-error">
              {error}
            </Callout>
          )}
        </fieldset>
      </SectionCard>
      <SectionCard title="Secrets" icon={<KeyRound />} description="Named credentials the plugin reads with ctx.secrets. Values are write-only.">
        {p.secrets.length ? (
          <ul className="flex flex-col gap-3">
            {p.secrets.map((s) => (
              <SecretRow key={s.name} pluginId={p.id} secret={s} canEdit={isAdmin} />
            ))}
          </ul>
        ) : (
          <p className="text-xs text-zinc-500">This plugin declares no secrets.</p>
        )}
      </SectionCard>
    </div>
  );
}

function SecretRow({ pluginId, secret, canEdit }: { pluginId: string; secret: PluginDetail['secrets'][number]; canEdit: boolean }) {
  const [value, setValue] = useState('');
  const set = useAction((v: string | null) => pluginsApi.setSecret(pluginId, secret.name, v), {
    invalidate: PLUGIN_KEYS,
    success: (_d, v) => (v === null ? `Cleared ${secret.name}` : `Saved ${secret.name}`),
    onSuccess: () => setValue(''),
  });
  return (
    <li className="rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-2.5" data-testid="plugin-secret">
      <div className="flex items-center gap-2">
        <span className="font-mono text-xs text-zinc-100">{secret.name}</span>
        <Badge tone={secret.set ? 'emerald' : 'amber'}>{secret.set ? 'Set' : 'Not set'}</Badge>
      </div>
      {secret.description && <p className="mt-1 text-xs text-zinc-500">{secret.description}</p>}
      {canEdit && (
        <form
          className="mt-2 flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (value) set.mutate(value);
          }}
        >
          <Input inputSize="sm" type="password" mono autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} placeholder={secret.set ? 'Replace value' : 'Value'} className="flex-1" />
          <Button size="sm" type="submit" disabled={!value} loading={set.isPending && set.variables !== null}>
            Save
          </Button>
          {secret.set && (
            <Button size="sm" variant="ghost" onClick={() => set.mutate(null)} loading={set.isPending && set.variables === null}>
              Clear
            </Button>
          )}
        </form>
      )}
    </li>
  );
}

function VersionsTab({ p }: { p: PluginDetail }) {
  const isAdmin = useCan('admin');
  const invalidate = useInvalidatePlugins();
  const [busy, setBusy] = useState<string | null>(null);
  const rollback = async (v: PluginVersion) => {
    const added = v.addedPermissions;
    const ok = await confirmDialog({
      title: `Roll back to ${v.version}?`,
      message: added.length
        ? `Version ${v.version} asks for permissions the current version does not have. Rolling back approves them: ${added.map((l) => l.text).join('; ')}.`
        : `${p.name} switches to the stored ${v.version} package and restarts. Settings and secrets are kept.`,
      confirmLabel: added.length ? 'Approve and roll back' : 'Roll back',
      danger: added.length > 0,
    });
    if (!ok) return;
    setBusy(v.version);
    try {
      const res = await pluginsApi.rollback(p.id, v.version, v.requested ?? undefined);
      await invalidate();
      if (res.loadError) toast.error(`Rolled back to ${v.version}, but it failed to start`, { description: res.loadError });
      else toast.success(`Rolled back ${p.name} to ${v.version}`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <SectionCard title="Versions" icon={<History />} description="Opsvorn keeps the last few packages so you can roll back without the registry." bodyClassName="p-0">
      <Table>
        <THead>
          <TH>Version</TH>
          <TH>Installed</TH>
          <TH>Source</TH>
          <TH>Signature</TH>
          <TH>Package</TH>
          <TH className="text-right">{isAdmin ? 'Action' : ''}</TH>
        </THead>
        <tbody>
          {p.versions.map((v) => (
            <TR key={v.version}>
              <TD>
                <span className="font-mono text-zinc-100">{v.version}</span>
                {v.active && (
                  <Badge tone="emerald" className="ml-2">
                    Active
                  </Badge>
                )}
                {!v.compatible && (
                  <Badge tone="amber" className="ml-2">
                    Incompatible
                  </Badge>
                )}
              </TD>
              <TD className="text-zinc-400">{relativeTime(v.installedAt)}</TD>
              <TD className="text-zinc-400">{sourceText(v.source)}</TD>
              <TD>
                <SignatureBadge signature={v.signature} />
              </TD>
              <TD className="font-mono text-xs text-zinc-500">
                <span title={v.sha256}>{v.sha256.slice(0, 10)}…</span> · {formatBytes(v.size)}
              </TD>
              <TD className="text-right">
                {isAdmin && !v.active && (
                  <Button size="xs" variant="secondary" icon={<RotateCcw />} disabled={!v.compatible} loading={busy === v.version} onClick={() => void rollback(v)} data-testid="plugin-rollback">
                    Roll back
                  </Button>
                )}
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
