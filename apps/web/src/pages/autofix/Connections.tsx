// Source-control connections that autofix reads code from and opens draft pull requests with.
import { GitBranch, KeyRound, Pencil, PlugZap, Plus, ServerCog, Trash2, Wand2 } from 'lucide-react';
import { useState } from 'react';
import {
  AUTOFIX_SCM_PROVIDERS,
  DEFAULT_SCM_API,
  type AutofixConnection,
  type AutofixConnectionInput,
  type AutofixScmProvider,
} from '@shared/autofix';
import { EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, SegmentedControl, TagInput, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { AF_KEY, autofixApi, useAutofixConnections } from './api';
import { AutofixNav, Callout } from './parts';

const PROVIDER_LABELS: Record<AutofixScmProvider, string> = { github: 'GitHub', gitlab: 'GitLab' };

const TOKEN_HINTS: Record<AutofixScmProvider, string> = {
  github: 'A fine-grained token with read and write access to contents and pull requests (and checks: read).',
  gitlab: 'A project or group access token with the api scope.',
};

interface Draft {
  name: string;
  provider: AutofixScmProvider;
  apiUrl: string;
  repos: string[];
  defaultBranch: string;
  token: string;
  clearToken: boolean;
  enabled: boolean;
}

const emptyDraft = (): Draft => ({ name: '', provider: 'github', apiUrl: DEFAULT_SCM_API.github, repos: [], defaultBranch: '', token: '', clearToken: false, enabled: true });

const toDraft = (c: AutofixConnection): Draft => ({
  name: c.name,
  provider: c.provider,
  apiUrl: c.apiUrl,
  repos: c.repos,
  defaultBranch: c.defaultBranch ?? '',
  token: '',
  clearToken: false,
  enabled: c.enabled,
});

function ConnectionModal({ open, onClose, editing }: { open: boolean; onClose: () => void; editing: AutofixConnection | null }) {
  const [d, setD] = useState<Draft>(() => (editing ? toDraft(editing) : emptyDraft()));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));
  const save = useAction(
    (input: AutofixConnectionInput) => (editing ? autofixApi.updateConnection(editing.id, input) : autofixApi.createConnection(input)),
    { invalidate: [AF_KEY], success: editing ? 'Connection saved' : 'Connection added', onSuccess: onClose },
  );
  const urlOk = !d.apiUrl.trim() || /^https?:\/\/[^\s/]+/i.test(d.apiUrl.trim());
  const valid = d.name.trim() && urlOk;
  const submit = () => {
    const input: AutofixConnectionInput = {
      name: d.name.trim(),
      provider: d.provider,
      apiUrl: d.apiUrl.trim() || undefined,
      repos: d.repos,
      defaultBranch: d.defaultBranch.trim() || null,
      enabled: d.enabled,
      token: d.token.trim() ? d.token.trim() : d.clearToken ? null : undefined,
    };
    save.mutate(input);
  };
  const changeProvider = (p: AutofixScmProvider) =>
    setD((x) => ({ ...x, provider: p, apiUrl: !x.apiUrl.trim() || x.apiUrl === DEFAULT_SCM_API[x.provider] ? DEFAULT_SCM_API[p] : x.apiUrl }));

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<GitBranch />}
      title={editing ? `Edit ${editing.name}` : 'Add a connection'}
      description="Autofix reads code through this connection and opens draft pull requests with it."
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!valid} loading={save.isPending} onClick={submit}>
            {editing ? 'Save' : 'Add connection'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) submit();
        }}
      >
        <FormGrid>
          <Field label="Name" required>
            <Input data-autofocus value={d.name} onChange={(e) => set('name', e.target.value)} placeholder="Acme GitHub" maxLength={100} />
          </Field>
          <Field label="Provider">
            <SegmentedControl<AutofixScmProvider>
              value={d.provider}
              onChange={changeProvider}
              options={AUTOFIX_SCM_PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABELS[p] }))}
            />
          </Field>
        </FormGrid>
        <Field label="API URL" hint="Change it for GitHub Enterprise Server or a self-managed GitLab." error={urlOk ? null : 'Use an http(s) URL'}>
          <Input mono value={d.apiUrl} onChange={(e) => set('apiUrl', e.target.value)} placeholder={DEFAULT_SCM_API[d.provider]} />
        </Field>
        <FormGrid>
          <Field label="Repositories" hint="Globs this connection serves, such as acme/*. Empty: any.">
            <TagInput value={d.repos} onChange={(v) => set('repos', v)} placeholder="acme/*" max={100} />
          </Field>
          <Field label="Default branch" hint="Used when a signal names no ref. Empty: the repository's default.">
            <Input mono value={d.defaultBranch} onChange={(e) => set('defaultBranch', e.target.value)} placeholder="main" />
          </Field>
        </FormGrid>
        <Field
          label="Access token"
          hint={
            <>
              {TOKEN_HINTS[d.provider]} It is encrypted at rest and never shown again.
              {editing?.hasToken && ' Leave it blank to keep the current token.'}
            </>
          }
        >
          <Input
            type="password"
            autoComplete="off"
            value={d.token}
            onChange={(e) => set('token', e.target.value)}
            placeholder={editing?.hasToken ? '••••••••  (unchanged)' : d.provider === 'github' ? 'github_pat_…' : 'glpat-…'}
            disabled={d.clearToken}
          />
        </Field>
        {editing?.hasToken && <Checkbox checked={d.clearToken} onChange={(v) => setD((x) => ({ ...x, clearToken: v, token: v ? '' : x.token }))} label="Remove the stored token" />}
        <Toggle checked={d.enabled} onChange={(v) => set('enabled', v)} label="Enabled" description="Disabled connections are not used for new sessions or pull requests." />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function ConnectionRow({ c, canEdit, onEdit }: { c: AutofixConnection; canEdit: boolean; onEdit: () => void }) {
  const test = useAction(() => autofixApi.testConnection(c.id), {
    invalidate: [AF_KEY],
    silent: true,
    onSuccess: (r) => (r.ok ? toast.success(r.message, { description: r.user ? `Signed in as ${r.user}` : undefined }) : toast.error('Connection failed', { description: r.message })),
  });
  const remove = useAction(() => autofixApi.deleteConnection(c.id), { invalidate: [AF_KEY], success: 'Connection removed' });
  const onDelete = async () => {
    const ok = await confirmDialog({
      title: `Remove ${c.name}?`,
      message: 'Open pull requests are no longer followed through this connection. Sessions keep their history.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (ok) remove.mutate();
  };
  return (
    <TR>
      <TD>
        <div className="flex items-center gap-2">
          <span className="font-medium text-zinc-100">{c.name}</span>
          {!c.enabled && <Badge tone="neutral">Disabled</Badge>}
        </div>
        <div className="mt-0.5 font-mono text-[11px] text-zinc-500">{c.apiUrl}</div>
      </TD>
      <TD>{PROVIDER_LABELS[c.provider]}</TD>
      <TD>
        {c.repos.length ? (
          <div className="flex max-w-xs flex-wrap gap-1">
            {c.repos.map((r) => (
              <code key={r} className="rounded bg-zinc-800/80 px-1.5 py-0.5 text-[11px] text-zinc-300">
                {r}
              </code>
            ))}
          </div>
        ) : (
          <span className="text-zinc-500">Any</span>
        )}
        {c.defaultBranch && <div className="mt-1 text-[11px] text-zinc-500">Default branch {c.defaultBranch}</div>}
      </TD>
      <TD>
        {c.hasToken ? (
          <Badge tone="emerald" icon={<KeyRound />}>
            Stored
          </Badge>
        ) : (
          <Badge tone="amber" icon={<KeyRound />}>
            Missing
          </Badge>
        )}
      </TD>
      <TD>
        <RelativeTime value={c.lastUsedAt} fallback="Never" />
        {c.lastError && (
          <div className="mt-0.5 max-w-xs truncate text-[11px] text-rose-400" title={c.lastError}>
            {c.lastError}
          </div>
        )}
      </TD>
      <TD className="text-right">
        {canEdit && (
          <div className="flex justify-end gap-1">
            <Button size="sm" icon={<PlugZap />} loading={test.isPending} onClick={() => test.mutate()} disabled={!c.hasToken}>
              Test
            </Button>
            <IconButton label="Edit" size="sm" onClick={onEdit}>
              <Pencil />
            </IconButton>
            <IconButton label="Remove" size="sm" variant="danger" onClick={onDelete}>
              <Trash2 />
            </IconButton>
          </div>
        )}
      </TD>
    </TR>
  );
}

export default function ConnectionsPage() {
  useDocumentTitle('Autofix connections');
  const canEdit = useCan('admin');
  const connections = useAutofixConnections();
  const [modal, setModal] = useState<{ editing: AutofixConnection | null } | null>(null);
  return (
    <div>
      <PageHeader
        icon={<Wand2 />}
        title="Autofix"
        description="GitHub and GitLab connections that autofix reads code from and opens draft pull requests with."
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setModal({ editing: null })}>
              Add connection
            </Button>
          )
        }
      />
      <AutofixNav />
      <QueryState query={connections}>
        {({ connections: list }) =>
          list.length ? (
            <div className="space-y-4">
              {list.every((c) => !c.enabled || !c.hasToken) && (
                <Callout tone="amber" icon={<KeyRound />} title="No usable connection">
                  Every connection is disabled or has no token, so patches stay suggestions.
                </Callout>
              )}
              <Card className="overflow-hidden">
                <Table>
                  <THead>
                    <TH>Connection</TH>
                    <TH>Provider</TH>
                    <TH>Repositories</TH>
                    <TH>Token</TH>
                    <TH>Last used</TH>
                    <TH />
                  </THead>
                  <tbody>
                    {list.map((c) => (
                      <ConnectionRow key={c.id} c={c} canEdit={canEdit} onEdit={() => setModal({ editing: c })} />
                    ))}
                  </tbody>
                </Table>
              </Card>
            </div>
          ) : (
            <EmptyState
              icon={<ServerCog />}
              title="No connections yet"
              description="Without a connection, autofix still explains problems and builds patches from the code it was given, but it cannot read repositories or open pull requests."
              action={
                canEdit && (
                  <Button variant="primary" icon={<Plus />} onClick={() => setModal({ editing: null })}>
                    Add connection
                  </Button>
                )
              }
            />
          )
        }
      </QueryState>
      {modal && <ConnectionModal open onClose={() => setModal(null)} editing={modal.editing} />}
    </div>
  );
}
