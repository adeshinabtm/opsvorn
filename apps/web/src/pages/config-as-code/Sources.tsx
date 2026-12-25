import { CircleCheck, CircleX, FolderGit2, KeyRound, MoreHorizontal, Pencil, Plus, RefreshCw, RotateCcw, Trash2, Webhook, Zap } from 'lucide-react';
import { useEffect, useState } from 'react';
import { CopyButton, CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, FormSection, Input, KeyValueEditor, MultiSelect, NumberInput, SegmentedControl, Toggle } from '../../components/form';
import { Drawer, Menu, Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan, useHosted } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { relativeTime } from '../../lib/format';
import { useAction, useChannels, useServices, useUsers } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { gitopsApi, useSourceHistory, useSources, type SourceInput, type SourceTestResult, type SourceType, type SourceView } from './api';
import { useSyncSource } from './actions';
import {
  CommitChip,
  IssueList,
  KindIcon,
  PlanStatusBadge,
  Section,
  SOURCE_TYPE_LABELS,
  SourceStatusBadge,
  SourceTypeIcon,
  SummaryChips,
  originLabel,
  sourceLocation,
  useGoToTab,
  useParam,
} from './parts';

// ------------------------------------------------------------------ form

interface FormState {
  name: string;
  type: SourceType;
  repo: string;
  branch: string;
  apiUrl: string;
  url: string;
  stripComponents: number;
  dir: string;
  path: string;
  variables: Record<string, string>;
  token: string;
  clearToken: boolean;
  webhookSecret: string;
  clearWebhookSecret: boolean;
  enabled: boolean;
  autoApply: boolean;
  prune: boolean;
  pollMinutes: number;
  revertDrift: boolean;
  notifyOnDrift: boolean;
  notifyChannelIds: string[];
  pageServiceId: string;
  runAsUserId: string;
}

const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);

function initialState(s: SourceView | null): FormState {
  const c = s?.config ?? {};
  return {
    name: s?.name ?? '',
    type: s?.type ?? 'github',
    repo: str(c.repo),
    branch: str(c.branch, 'main'),
    apiUrl: str(c.apiUrl) === 'https://api.github.com' ? '' : str(c.apiUrl),
    url: str(c.url),
    stripComponents: typeof c.stripComponents === 'number' ? c.stripComponents : 0,
    dir: str(c.dir),
    path: str(c.path),
    variables: { ...(c.variables ?? {}) },
    token: '',
    clearToken: false,
    webhookSecret: '',
    clearWebhookSecret: false,
    enabled: s?.enabled ?? true,
    autoApply: s?.autoApply ?? false,
    prune: s?.prune ?? false,
    pollMinutes: s?.pollMinutes ?? 5,
    revertDrift: s?.revertDrift ?? false,
    notifyOnDrift: s?.notifyOnDrift ?? true,
    notifyChannelIds: s?.notifyChannelIds ?? [],
    pageServiceId: s?.pageServiceId ?? '',
    runAsUserId: s?.runAsUserId ?? '',
  };
}

function configOf(f: FormState): Record<string, unknown> {
  const base: Record<string, unknown> = { path: f.path.trim(), ...(Object.keys(f.variables).length ? { variables: f.variables } : {}) };
  if (f.type === 'github') return { ...base, repo: f.repo.trim(), branch: f.branch.trim() || 'main', ...(f.apiUrl.trim() ? { apiUrl: f.apiUrl.trim() } : {}) };
  if (f.type === 'https') return { ...base, url: f.url.trim(), stripComponents: f.stripComponents };
  return { ...base, dir: f.dir.trim() };
}

function toInput(f: FormState, editing: boolean): SourceInput {
  const body: SourceInput = {
    name: f.name.trim(),
    type: f.type,
    config: configOf(f),
    enabled: f.enabled,
    autoApply: f.autoApply,
    prune: f.prune,
    pollMinutes: f.pollMinutes,
    revertDrift: f.revertDrift,
    notifyOnDrift: f.notifyOnDrift,
    notifyChannelIds: f.notifyChannelIds,
    pageServiceId: f.pageServiceId || null,
    runAsUserId: f.runAsUserId || null,
  };
  if (f.token) body.token = f.token;
  else if (editing && f.clearToken) body.token = null;
  if (f.webhookSecret) body.webhookSecret = f.webhookSecret;
  else if (editing && f.clearWebhookSecret) body.webhookSecret = null;
  return body;
}

function randomSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function TestResultView({ result }: { result: SourceTestResult }) {
  if (!result.ok) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2.5 text-xs text-rose-200">
        <CircleX className="mt-0.5 size-3.5 shrink-0" />
        <span className="break-words">{result.error ?? 'The source could not be read'}</span>
      </div>
    );
  }
  if (result.unchanged) {
    return <p className="text-xs text-emerald-300">Connected; the commit has not changed since the last sync.</p>;
  }
  const kinds = Object.entries(result.kinds ?? {});
  return (
    <div className="space-y-2.5 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.05] px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-emerald-200">
        <CircleCheck className="size-3.5" />
        <span>
          Read {result.fileCount ?? 0} file{result.fileCount === 1 ? '' : 's'} with {result.documents ?? 0} document{result.documents === 1 ? '' : 's'}
        </span>
        <CommitChip commit={result.commit} />
        {result.message && <span className="max-w-[20rem] truncate text-zinc-400">{result.message}</span>}
      </div>
      {kinds.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {kinds.map(([k, n]) => (
            <Badge key={k} tone="neutral" icon={<KindIcon kind={k} className="text-current" />}>
              {n} {k}
            </Badge>
          ))}
        </div>
      )}
      {(result.files ?? []).length > 0 && (
        <details className="text-xs text-zinc-400">
          <summary className="cursor-pointer text-zinc-500 hover:text-zinc-300">Files</summary>
          <ul className="mt-1 max-h-40 space-y-0.5 overflow-auto font-mono text-[11px]">
            {result.files!.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </details>
      )}
      <IssueList tone="error" title="Errors in the documents" issues={result.errors ?? []} />
      <IssueList tone="warning" title="Warnings" issues={result.warnings ?? []} />
    </div>
  );
}

function SourceForm({ source, open, onClose, onSaved }: { source: SourceView | null; open: boolean; onClose: () => void; onSaved: (s: SourceView) => void }) {
  const [f, setF] = useState<FormState>(() => initialState(source));
  const [test, setTest] = useState<SourceTestResult | null>(null);
  const [generated, setGenerated] = useState<string | null>(null);
  const channels = useChannels();
  const services = useServices();
  const users = useUsers();
  const hosted = useHosted();
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((p) => ({ ...p, [k]: v }));
  useEffect(() => {
    if (open) {
      setF(initialState(source));
      setTest(null);
      setGenerated(null);
    }
  }, [open, source]);

  const editing = !!source;
  const save = useAction((body: SourceInput) => (source ? gitopsApi.updateSource(source.id, body) : gitopsApi.createSource(body)), {
    invalidate: [['gitops']],
    success: source ? 'Source saved' : 'Source added',
    onSuccess: ({ source: s }) => onSaved(s),
  });
  const runTest = useAction(
    () =>
      source && !f.token && !editingConfig(source, f)
        ? gitopsApi.testSavedSource(source.id)
        : gitopsApi.testSource({ name: f.name || undefined, type: f.type, config: configOf(f), token: f.token || undefined }),
    { onSuccess: (r) => setTest(r), silent: true, onError: (err) => setTest({ ok: false, error: errorMessage(err) }) },
  );
  const missing =
    !f.name.trim() || (f.type === 'github' && !/^[\w.-]+\/[\w.-]+$/.test(f.repo.trim())) || (f.type === 'https' && !f.url.trim()) || (f.type === 'directory' && !f.dir.trim());
  const admins = (users.data ?? []).filter((u) => u.role === 'admin');

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<FolderGit2 />}
      title={source ? `Edit ${source.name}` : 'Add a source'}
      description="Opsvorn reads YAML and JSON documents from the source and plans them against what exists."
      footer={
        <>
          <Button variant="ghost" icon={<Zap />} loading={runTest.isPending} disabled={missing} onClick={() => runTest.mutate()} className="mr-auto">
            Test connection
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={missing} onClick={() => save.mutate(toInput(f, editing))}>
            {editing ? 'Save' : 'Add source'}
          </Button>
        </>
      }
    >
      <form
        className="max-h-[68vh] overflow-y-auto pr-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (!missing) save.mutate(toInput(f, editing));
        }}
      >
        <FormSection title="Location" description="Where the documents live. Every YAML and JSON file under the path is read.">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,1fr)_auto]">
            <Field label="Name" required>
              <Input value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="production-config" autoFocus />
            </Field>
            <Field label="Type">
              <SegmentedControl<SourceType>
                value={f.type}
                onChange={(t) => set('type', t)}
                options={(hosted ? (['github', 'https'] as const) : (['github', 'https', 'directory'] as const)).map((t) => ({ value: t, label: SOURCE_TYPE_LABELS[t], icon: <SourceTypeIcon type={t} /> }))}
              />
            </Field>
          </div>
          {f.type === 'github' && (
            <FormGrid>
              <Field label="Repository" required hint="owner/name">
                <Input value={f.repo} onChange={(e) => set('repo', e.target.value)} placeholder="acme/opsvorn-config" mono />
              </Field>
              <Field label="Branch">
                <Input value={f.branch} onChange={(e) => set('branch', e.target.value)} placeholder="main" mono />
              </Field>
              <Field label="Path" hint="Folder inside the repository; empty reads the whole repository.">
                <Input value={f.path} onChange={(e) => set('path', e.target.value)} placeholder="opsvorn/" mono />
              </Field>
              <Field label="API URL" hint="For GitHub Enterprise Server, for example https://github.example.com/api/v3.">
                <Input value={f.apiUrl} onChange={(e) => set('apiUrl', e.target.value)} placeholder="https://api.github.com" mono />
              </Field>
            </FormGrid>
          )}
          {f.type === 'https' && (
            <FormGrid>
              <Field label="URL" required hint="A .tar.gz archive (GitLab, Gitea, Bitbucket, S3…) or a single YAML or JSON file." className="sm:col-span-2">
                <Input value={f.url} onChange={(e) => set('url', e.target.value)} placeholder="https://gitlab.example.com/ops/opsvorn-config/-/archive/main/opsvorn-config-main.tar.gz" mono />
              </Field>
              <Field label="Path" hint="Folder inside the archive.">
                <Input value={f.path} onChange={(e) => set('path', e.target.value)} placeholder="opsvorn/" mono />
              </Field>
              <Field label="Strip leading folders" hint="1 for most Git hosting archives.">
                <NumberInput value={f.stripComponents} onChange={(n) => set('stripComponents', n ?? 0)} min={0} max={5} />
              </Field>
            </FormGrid>
          )}
          {f.type === 'directory' && (
            <FormGrid>
              <Field label="Directory" required hint="An absolute path on the Opsvorn server, such as a mounted checkout." className="sm:col-span-2">
                <Input value={f.dir} onChange={(e) => set('dir', e.target.value)} placeholder="/srv/opsvorn-config" mono />
              </Field>
              <Field label="Path" hint="Subfolder of the directory.">
                <Input value={f.path} onChange={(e) => set('path', e.target.value)} placeholder="" mono />
              </Field>
            </FormGrid>
          )}
        </FormSection>

        <FormSection title="Credentials" description="Stored encrypted and never shown again.">
          {f.type !== 'directory' && (
            <Field
              label={f.type === 'github' ? 'Access token' : 'Bearer token'}
              hint={
                f.type === 'github'
                  ? 'A fine-grained token with read access to Contents. Not needed for public repositories.'
                  : 'Sent as Authorization: Bearer. Not needed for public URLs.'
              }
              aside={
                source?.hasToken && !f.token ? (
                  <Toggle size="sm" checked={f.clearToken} onChange={(v) => set('clearToken', v)} label={<span className="text-xs text-zinc-400">Remove</span>} />
                ) : undefined
              }
            >
              <Input
                type="password"
                autoComplete="new-password"
                value={f.token}
                onChange={(e) => set('token', e.target.value)}
                placeholder={source?.hasToken ? (f.clearToken ? 'The token will be removed' : '•••••••• (set; type to replace)') : 'Optional'}
                leading={<KeyRound className="size-3.5" />}
              />
            </Field>
          )}
          <Field
            label="Webhook secret"
            hint="Pushes sync immediately when the webhook is signed with this secret. Without one, the source only syncs on the poll interval and manually."
            aside={
              <div className="flex items-center gap-2">
                {source?.hasWebhookSecret && !f.webhookSecret && (
                  <Toggle size="sm" checked={f.clearWebhookSecret} onChange={(v) => set('clearWebhookSecret', v)} label={<span className="text-xs text-zinc-400">Remove</span>} />
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    const s = randomSecret();
                    set('webhookSecret', s);
                    setGenerated(s);
                  }}
                >
                  Generate
                </Button>
              </div>
            }
          >
            <Input
              type={generated && f.webhookSecret === generated ? 'text' : 'password'}
              autoComplete="new-password"
              mono={!!generated && f.webhookSecret === generated}
              value={f.webhookSecret}
              onChange={(e) => set('webhookSecret', e.target.value)}
              placeholder={source?.hasWebhookSecret ? (f.clearWebhookSecret ? 'The secret will be removed' : '•••••••• (set; type to replace)') : 'Optional'}
              leading={<Webhook className="size-3.5" />}
              trailing={generated && f.webhookSecret === generated ? <CopyButton text={generated} size="xs" /> : undefined}
            />
          </Field>
          {generated && f.webhookSecret === generated && <p className="text-xs text-amber-200/90">Copy the secret now; paste it into the webhook settings of your repository.</p>}
        </FormSection>

        <FormSection title="Applying" description="Plans can apply automatically or wait for someone to approve them.">
          <div className="space-y-3">
            <Toggle
              checked={f.autoApply}
              onChange={(v) => set('autoApply', v)}
              label="Apply automatically"
              description="Changes apply as soon as they are synced. When off, each new commit creates a plan that waits for approval."
            />
            <Toggle
              checked={f.prune}
              onChange={(v) => set('prune', v)}
              label="Prune"
              description="Delete resources this source manages once they are removed from the documents. An empty checkout never prunes."
            />
            <Toggle checked={f.enabled} onChange={(v) => set('enabled', v)} label="Enabled" description="Paused sources ignore webhooks and polling; manual syncs still work." />
          </div>
          <FormGrid>
            <Field label="Poll every" hint="0 turns polling off (webhook and manual syncs only).">
              <NumberInput value={f.pollMinutes} onChange={(n) => set('pollMinutes', n ?? 0)} min={0} max={1440} suffix="minutes" />
            </Field>
            <Field label="Run as" hint="Changes are made as this admin. Defaults to whoever added the source.">
              <MultiSelect
                single
                value={f.runAsUserId ? [f.runAsUserId] : []}
                onChange={(v) => set('runAsUserId', v[0] ?? '')}
                placeholder="The source's creator"
                options={admins.map((u) => ({ value: u.id, label: u.name, hint: u.email }))}
              />
            </Field>
          </FormGrid>
          <Field label="Variables" hint="Values for envRef references in the documents, so one repository can serve several environments. Not secret.">
            <KeyValueEditor key={`${open}-${source?.id ?? 'new'}`} value={f.variables} onChange={(v) => set('variables', v)} keyPlaceholder="NAME" valuePlaceholder="value" addLabel="Add variable" />
          </Field>
        </FormSection>

        <FormSection title="Drift and failures" description="Drift is a managed resource edited outside code.">
          <div className="space-y-3">
            <Toggle checked={f.notifyOnDrift} onChange={(v) => set('notifyOnDrift', v)} label="Notify on drift" description="Send drift and sync failures to the channels below." />
            <Toggle
              checked={f.revertDrift}
              onChange={(v) => set('revertDrift', v)}
              label="Revert drift"
              description="Re-apply the last applied documents when drift is found, undoing changes made by hand."
            />
          </div>
          <FormGrid>
            <Field label="Notification channels">
              <MultiSelect
                value={f.notifyChannelIds}
                onChange={(v) => set('notifyChannelIds', v)}
                placeholder="No channels"
                options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
              />
            </Field>
            <Field label="Page a service" hint="Failed syncs open an incident on this service and resolve it once a sync succeeds.">
              <MultiSelect
                single
                value={f.pageServiceId ? [f.pageServiceId] : []}
                onChange={(v) => set('pageServiceId', v[0] ?? '')}
                placeholder="Don't page"
                options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
              />
            </Field>
          </FormGrid>
        </FormSection>
        {test && (
          <FormSection title="Connection test">
            <TestResultView result={test} />
          </FormSection>
        )}
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}

/** Whether the form changes where the source reads from (then the saved source cannot be tested as is). */
function editingConfig(source: SourceView, f: FormState): boolean {
  return source.type !== f.type || JSON.stringify(configOf(initialState(source))) !== JSON.stringify(configOf(f));
}

// ------------------------------------------------------------------ drawer

function SourceDrawer({ source, onClose, onEdit }: { source: SourceView; onClose: () => void; onEdit: () => void }) {
  const isAdmin = useCan('admin');
  const canSync = useCan('responder');
  const go = useGoToTab();
  const history = useSourceHistory(source.id);
  const channels = useChannels();
  const services = useServices();
  const users = useUsers();
  const sync = useSyncSource();
  const [test, setTest] = useState<SourceTestResult | null>(null);
  const runTest = useAction(() => gitopsApi.testSavedSource(source.id), {
    silent: true,
    onSuccess: setTest,
    onError: (err) => setTest({ ok: false, error: errorMessage(err) }),
  });
  const del = useAction(() => gitopsApi.deleteSource(source.id), {
    invalidate: [['gitops']],
    onSuccess: (r) => {
      toast.success(`Deleted ${source.name}`, { description: r.released ? `${r.released} resource${r.released === 1 ? ' was' : 's were'} released from code management.` : undefined });
      onClose();
    },
  });
  const toggle = useAction((enabled: boolean) => gitopsApi.updateSource(source.id, { enabled }), { invalidate: [['gitops']], success: (_r, v) => (v ? 'Source resumed' : 'Source paused') });
  const c = source.config;
  const vars = Object.entries(source.config.variables ?? {});
  const channelNames = source.notifyChannelIds.map((id) => channels.data?.find((x) => x.id === id)?.name ?? id);
  const user = (id: string | null) => (id ? (users.data?.find((u) => u.id === id)?.name ?? id) : null);
  const failing = source.lastStatus === 'failed' || source.lastStatus === 'partial';

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          <SourceTypeIcon type={source.type} className="size-4 text-zinc-400" />
          {source.name}
        </span>
      }
      description={<span className="font-mono text-xs">{sourceLocation(source)}</span>}
    >
      <div className="space-y-6">
        <div className="flex flex-wrap items-center gap-2">
          <SourceStatusBadge status={source.lastStatus} enabled={source.enabled} />
          <CommitChip commit={source.lastCommit} />
          <span className="text-xs text-zinc-500">{source.lastSyncAt ? `Synced ${relativeTime(source.lastSyncAt)}` : 'Never synced'}</span>
          {source.nextSyncAt && source.enabled && <span className="text-xs text-zinc-500">· next poll {relativeTime(source.nextSyncAt)}</span>}
          <div className="ml-auto flex items-center gap-1.5">
            {canSync && (
              <Button size="sm" variant="primary" icon={<RefreshCw />} loading={sync.isPending && !sync.variables?.force} disabled={sync.isPending} onClick={() => sync.mutate({ id: source.id, name: source.name })}>
                Sync now
              </Button>
            )}
            {(canSync || isAdmin) && (
              <Menu
                align="right"
                width="w-56"
                trigger={({ toggle: t }) => (
                  <IconButton label="More actions" onClick={t}>
                    <MoreHorizontal className="size-4" />
                  </IconButton>
                )}
                items={[
                  ...(canSync
                    ? [{ label: 'Force re-sync', icon: <RotateCcw className="size-3.5" />, hint: 'Plan again even if the commit did not change', onClick: () => sync.mutate({ id: source.id, name: source.name, force: true }) }]
                    : []),
                  ...(isAdmin
                    ? [
                        { label: 'Test connection', icon: <Zap className="size-3.5" />, onClick: () => runTest.mutate() },
                        { label: 'Edit', icon: <Pencil className="size-3.5" />, onClick: onEdit },
                        { label: source.enabled ? 'Pause' : 'Resume', onClick: () => toggle.mutate(!source.enabled) },
                        'divider' as const,
                        {
                          label: 'Delete source',
                          icon: <Trash2 className="size-3.5" />,
                          danger: true,
                          onClick: async () => {
                            const ok = await confirmDialog({
                              title: `Delete ${source.name}?`,
                              message: `The ${source.managed} resource${source.managed === 1 ? '' : 's'} it manages are kept and released from code management. Its plans stay in the history.`,
                              confirmLabel: 'Delete source',
                              danger: true,
                              typeToConfirm: source.name,
                            });
                            if (ok) del.mutate();
                          },
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </div>
        </div>
        {failing && source.lastError && (
          <IssueList tone="error" title={source.lastStatus === 'partial' ? 'The last sync was partially applied' : 'The last sync failed'} issues={[{ message: source.lastError }]} />
        )}
        {(runTest.isPending || test) && (
          <Section title="Connection test">{runTest.isPending ? <p className="text-xs text-zinc-500">Reading the source…</p> : test && <TestResultView result={test} />}</Section>
        )}

        <Section title="Configuration">
          <DescriptionList
            items={[
              ['Type', SOURCE_TYPE_LABELS[source.type]],
              source.type === 'github' && ['Repository', <span className="font-mono text-xs">{str(c.repo)}</span>],
              source.type === 'github' && ['Branch', <span className="font-mono text-xs">{str(c.branch, 'main')}</span>],
              source.type === 'github' && str(c.apiUrl) !== 'https://api.github.com' && ['API URL', <span className="font-mono text-xs">{str(c.apiUrl)}</span>],
              source.type === 'https' && ['URL', <span className="font-mono text-xs break-all">{str(c.url)}</span>],
              source.type === 'https' && ['Strip folders', String(c.stripComponents ?? 0)],
              source.type === 'directory' && ['Directory', <span className="font-mono text-xs">{str(c.dir)}</span>],
              ['Path', str(c.path) ? <span className="font-mono text-xs">{str(c.path)}</span> : <span className="text-zinc-500">Everything</span>],
              ['Applying', source.autoApply ? 'Automatically' : 'After approval'],
              ['Prune', source.prune ? 'Deletes resources removed from the documents' : 'Off'],
              ['Polling', source.pollMinutes ? `Every ${source.pollMinutes} minute${source.pollMinutes === 1 ? '' : 's'}` : 'Off (webhook and manual)'],
              [
                'Drift',
                source.revertDrift
                  ? source.notifyOnDrift
                    ? 'Alerts, then reverts automatically'
                    : 'Reverts automatically'
                  : source.notifyOnDrift
                    ? 'Alerts when a resource changes outside Git'
                    : 'Tracked only',
              ],
              ['Notify', channelNames.length ? channelNames.join(', ') : <span className="text-zinc-500">No channels</span>],
              ['Pages', source.pageServiceId ? (services.data?.find((s) => s.id === source.pageServiceId)?.name ?? source.pageServiceId) : <span className="text-zinc-500">Nobody</span>],
              ['Runs as', user(source.runAsUserId) ?? `${user(source.createdBy) ?? 'the creator'} (creator)`],
              source.type !== 'directory' && ['Token', source.hasToken ? <Badge tone="emerald">Set</Badge> : <span className="text-zinc-500">None</span>],
              ['Managed', `${source.managed} resource${source.managed === 1 ? '' : 's'}${source.drifted ? `, ${source.drifted} drifted` : ''}`],
              ['Added', <RelativeTime value={source.createdAt} />],
            ]}
          />
        </Section>

        {vars.length > 0 && (
          <Section title="Variables">
            <div className="overflow-hidden rounded-lg border border-zinc-800">
              {vars.map(([k, v]) => (
                <div key={k} className="flex gap-3 border-b border-zinc-800/60 px-3 py-1.5 font-mono text-xs last:border-b-0">
                  <span className="w-48 shrink-0 text-zinc-400">{k}</span>
                  <span className="min-w-0 break-all text-zinc-200">{v}</span>
                </div>
              ))}
            </div>
          </Section>
        )}

        <Section title="Push webhook">
          <div className="space-y-2 text-xs leading-relaxed text-zinc-400">
            <CopyField value={source.webhookUrl} />
            {source.hasWebhookSecret ? (
              <p>
                In GitHub, open <span className="text-zinc-200">Settings → Webhooks → Add webhook</span>, paste this URL, choose{' '}
                <span className="font-mono text-zinc-300">application/json</span>, enter the secret and send just the push event. GitLab works too with the secret
                as its token.
              </p>
            ) : (
              <p className="text-amber-200/90">Set a webhook secret on the source to accept webhooks; deliveries are rejected until then.</p>
            )}
          </div>
        </Section>

        <Section title="History">
          {history.isLoading ? (
            <LoadingState />
          ) : history.error ? (
            <ErrorState error={history.error} onRetry={() => void history.refetch()} />
          ) : !history.data?.plans.length ? (
            <p className="text-xs text-zinc-500">No syncs yet.</p>
          ) : (
            <div className="overflow-hidden rounded-lg border border-zinc-800">
              {history.data.plans.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => go('plans', { plan: p.id })}
                  className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-800/60 px-3 py-2 text-left last:border-b-0 hover:bg-zinc-800/30"
                >
                  <span className="w-32 shrink-0">
                    <PlanStatusBadge status={p.status} />
                  </span>
                  <CommitChip commit={p.commit} />
                  <span className="min-w-0 flex-1 truncate text-xs text-zinc-300">{p.commitMessage ?? p.error ?? (p.trigger ? `${p.trigger} sync` : originLabel(p.origin))}</span>
                  <SummaryChips summary={p.summary} />
                  <span className="w-20 text-right text-[11px] text-zinc-500">{relativeTime(p.createdAt)}</span>
                </button>
              ))}
            </div>
          )}
        </Section>
      </div>
    </Drawer>
  );
}

// ------------------------------------------------------------------ tab

export function SourcesTab() {
  const q = useSources();
  const isAdmin = useCan('admin');
  const canSync = useCan('responder');
  const sync = useSyncSource();
  const [selected, setSelected] = useParam('source');
  const [isNew, setNew] = useParam('new');
  const [editing, setEditing] = useState<SourceView | null>(null);
  const sources = q.data?.sources ?? [];
  const current = sources.find((s) => s.id === selected) ?? null;
  const formOpen = (isNew === '1' && isAdmin) || !!editing;
  const closeForm = () => {
    setEditing(null);
    setNew(null);
  };

  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-[13px] text-zinc-500">
          Sources sync documents from Git on every push (webhook), on a timer, or when you click Sync. Each source owns the resources it creates; other sources
          can't change them unless they take them over.
        </p>
        {isAdmin && (
          <Button variant="primary" icon={<Plus />} onClick={() => setNew('1')}>
            Add source
          </Button>
        )}
      </div>
      {sources.length === 0 ? (
        <EmptyState
          icon={<FolderGit2 />}
          title="No sources"
          description={isAdmin ? 'Add a repository or an archive to sync configuration from.' : 'An admin can add a repository to sync configuration from.'}
          action={
            isAdmin && (
              <Button variant="primary" icon={<Plus />} onClick={() => setNew('1')}>
                Add source
              </Button>
            )
          }
        />
      ) : (
        <Table>
          <THead>
            <TH>Source</TH>
            <TH>Status</TH>
            <TH>Last sync</TH>
            <TH>Managed</TH>
            <TH>Mode</TH>
            <TH className="w-24" />
          </THead>
          <tbody>
            {sources.map((s) => (
              <TR key={s.id} onClick={() => setSelected(s.id)} selected={s.id === selected}>
                <TD>
                  <div className="flex items-center gap-2.5">
                    <SourceTypeIcon type={s.type} className="text-zinc-500" />
                    <div className="min-w-0">
                      <div className="font-medium text-zinc-100">{s.name}</div>
                      <div className="max-w-[22rem] truncate font-mono text-[11px] text-zinc-500">{sourceLocation(s)}</div>
                    </div>
                  </div>
                </TD>
                <TD>
                  <SourceStatusBadge status={s.lastStatus} enabled={s.enabled} />
                  {s.lastError && (s.lastStatus === 'failed' || s.lastStatus === 'partial') && (
                    <div className="mt-1 max-w-[16rem] truncate text-[11px] text-rose-300" title={s.lastError}>
                      {s.lastError}
                    </div>
                  )}
                </TD>
                <TD>
                  <div className="flex items-center gap-2 text-xs text-zinc-400">
                    <RelativeTime value={s.lastSyncAt} fallback="Never" />
                    <CommitChip commit={s.lastCommit} />
                  </div>
                </TD>
                <TD>
                  <span className="tabular text-zinc-200">{s.managed}</span>
                  {s.drifted > 0 && (
                    <Badge tone="amber" className="ml-2">
                      {s.drifted} drifted
                    </Badge>
                  )}
                </TD>
                <TD>
                  <div className="flex flex-wrap gap-1">
                    <Badge tone={s.autoApply ? 'accent' : 'neutral'}>{s.autoApply ? 'Auto-apply' : 'Approval'}</Badge>
                    {s.prune && <Badge tone="rose">Prune</Badge>}
                    {s.hasWebhookSecret && (
                      <Badge tone="sky" icon={<Webhook />}>
                        Webhook
                      </Badge>
                    )}
                  </div>
                </TD>
                <TD className="text-right">
                  {canSync && (
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={<RefreshCw />}
                      loading={sync.isPending && sync.variables?.id === s.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        sync.mutate({ id: s.id, name: s.name });
                      }}
                    >
                      Sync
                    </Button>
                  )}
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-3 text-xs leading-relaxed text-zinc-500">
        Prefer CI? Run <span className="font-mono text-zinc-300">opsvornctl apply</span> from your pipeline instead of adding a source; plans from both show up in
        the history.
      </div>
      <SourceForm
        open={formOpen}
        source={editing}
        onClose={closeForm}
        onSaved={(s) => {
          closeForm();
          setSelected(s.id);
        }}
      />
      {current && !formOpen && <SourceDrawer source={current} onClose={() => setSelected(null)} onEdit={() => setEditing(current)} />}
    </div>
  );
}
