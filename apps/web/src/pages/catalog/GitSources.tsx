import { clsx } from 'clsx';
import { CircleAlert, ExternalLink, GitBranch, GitCommitHorizontal, GitMerge, KeyRound, MoreHorizontal, Pencil, Plus, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { ENTITY_FIELD_LABELS, type EntityField, type GitSource, type GitSyncResult } from '@shared/catalog';
import { CodeBlock, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, Input, Select, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useCatalogConflicts, useDeleteGitSource, useResolveConflict, useSaveGitSource, useSyncGitSource, useToggleGitSource, useGitSources, type CatalogConflictRow, type GitSourceInput } from './api';
import { CatalogNav, EntityLink, Label, showValue } from './parts';

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const INTERVALS = [5, 15, 30, 60, 360, 1440];
const intervalText = (m: number) => (m < 60 ? `${m} min` : m < 1440 ? `${m / 60} h` : m === 1440 ? 'day' : `${m} min`);

const SAMPLE = `# catalog-info.yaml (or entity.datadog.yaml) in the repository
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: payments
  annotations:
    opsvorn.com/tier: critical
    opsvorn.com/oncall-service: Payments
spec:
  type: service
  lifecycle: production
  owner: payments
  dependsOn: [resource:payments-db]`;

/** Web URL for a repository path, for github.com and GitHub Enterprise. */
function repoWebUrl(src: Pick<GitSource, 'apiUrl' | 'repo' | 'branch'>, path?: string): string {
  const base = /^https:\/\/api\.github\.com\/?$/.test(src.apiUrl) ? 'https://github.com' : src.apiUrl.replace(/\/api\/v3\/?$/, '').replace(/\/+$/, '');
  return `${base}/${src.repo}${path !== undefined ? `/tree/${src.branch}/${path}` : ''}`;
}

/** Repositories whose catalog-info.yaml and entity.datadog.yaml files define the catalog. */
export default function GitSources() {
  useDocumentTitle('Git sources');
  const isAdmin = useCan('admin');
  const canResolve = useCan('responder');
  const sources = useGitSources();
  const conflicts = useCatalogConflicts();
  const [editing, setEditing] = useState<GitSource | 'new' | null>(null);
  const [results, setResults] = useState<Record<string, GitSyncResult>>({});
  const sync = useSyncGitSource((r, id) => setResults((m) => ({ ...m, [id]: r })));

  return (
    <>
      <PageHeader
        icon={<GitBranch />}
        title="Git sources"
        description="Keep the catalog as code. Opsvorn reads catalog-info.yaml, entity.datadog.yaml and service.datadog.yaml files from GitHub repositories on a schedule. Files win, except where someone edited the same field in Opsvorn."
        actions={
          isAdmin && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              Add repository
            </Button>
          )
        }
      />
      <CatalogNav />

      {sources.error ? (
        <Card>
          <ErrorState error={sources.error} onRetry={() => sources.refetch()} />
        </Card>
      ) : !sources.data ? (
        <LoadingState />
      ) : sources.data.length === 0 ? (
        <Card className="p-2">
          <EmptyState
            icon={<GitBranch />}
            title="No repositories yet"
            description="Connect a GitHub repository that holds entity definitions. Use a fine-grained token with read access to contents for private repositories."
            action={
              isAdmin ? (
                <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                  Add repository
                </Button>
              ) : undefined
            }
          />
          <div className="mx-auto mb-6 max-w-xl">
            <CodeBlock code={SAMPLE} label="catalog-info.yaml" />
          </div>
        </Card>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {sources.data.map((s) => (
            <SourceCard
              key={s.id}
              src={s}
              isAdmin={isAdmin}
              result={results[s.id]}
              syncing={sync.isPending && sync.variables?.id === s.id}
              onSync={(force) => sync.mutate({ id: s.id, force })}
              onEdit={() => setEditing(s)}
            />
          ))}
        </div>
      )}

      <div className="mt-6">
        <SectionCard
          title="Conflicts"
          icon={<GitMerge />}
          description="Fields changed both in Opsvorn and in git since the last sync. The Opsvorn value stays until someone chooses."
          bodyClassName="p-0"
          actions={conflicts.data && conflicts.data.length > 0 ? <Badge tone="amber">{conflicts.data.length}</Badge> : undefined}
        >
          {conflicts.error ? (
            <ErrorState error={conflicts.error} onRetry={() => conflicts.refetch()} />
          ) : !conflicts.data ? (
            <LoadingState />
          ) : conflicts.data.length === 0 ? (
            <p className="px-4 py-4 text-[13px] text-zinc-500">No conflicts. Every git-managed entity matches its file, or local edits agree with it.</p>
          ) : (
            <Table>
              <THead>
                <TH>Entity</TH>
                <TH>Field</TH>
                <TH>In Opsvorn</TH>
                <TH>In git</TH>
                <TH className="text-right">{canResolve ? 'Resolve' : ''}</TH>
              </THead>
              <tbody>
                {conflicts.data.map((c) => (
                  <ConflictRow key={`${c.ref}-${c.field}`} c={c} canResolve={canResolve} />
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>
      </div>

      {isAdmin && <SourceEditor open={editing !== null} onClose={() => setEditing(null)} src={editing === 'new' ? null : editing} />}
    </>
  );
}

function SourceCard({
  src,
  isAdmin,
  result,
  syncing,
  onSync,
  onEdit,
}: {
  src: GitSource;
  isAdmin: boolean;
  result: GitSyncResult | undefined;
  syncing: boolean;
  onSync: (force: boolean) => void;
  onEdit: () => void;
}) {
  const toggle = useToggleGitSource();
  const del = useDeleteGitSource();
  const remove = async () => {
    const ok = await confirmDialog({
      title: `Remove ${src.name}?`,
      message: `Its ${src.entities} ${src.entities === 1 ? 'entity stays' : 'entities stay'} in the catalog and become editable in Opsvorn. Nothing is deleted from the repository.`,
      confirmLabel: 'Remove source',
      danger: true,
    });
    if (ok) del.mutate(src.id);
  };
  const stats = src.lastStats;
  const status = !src.enabled ? (
    <Badge tone="neutral">Paused</Badge>
  ) : src.lastStatus === 'ok' ? (
    <Badge tone="emerald">Synced</Badge>
  ) : src.lastStatus === 'error' ? (
    <Badge tone="rose">Failing</Badge>
  ) : (
    <Badge tone="neutral">Waiting for first sync</Badge>
  );
  const warnings = result?.warnings ?? [];
  return (
    <Card className={clsx('flex flex-col', !src.enabled && 'opacity-80')}>
      <div className="flex items-start gap-3 border-b border-zinc-800/80 px-4 py-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-300 ring-1 ring-violet-500/25 ring-inset">
          <GitBranch className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-[14px] font-semibold text-zinc-100">{src.name}</span>
            {status}
          </div>
          <a href={repoWebUrl(src, src.path)} target="_blank" rel="noreferrer" className="mt-0.5 inline-flex items-center gap-1 font-mono text-xs text-zinc-400 hover:text-accent-300">
            {src.repo}
            <span className="text-zinc-600">@</span>
            {src.branch}
            {src.path && <span className="text-zinc-500">/{src.path}</span>}
            <ExternalLink className="size-3" />
          </a>
        </div>
        {isAdmin && (
          <div className="flex shrink-0 items-center gap-1">
            <Toggle checked={src.enabled} onChange={(on) => toggle.mutate({ id: src.id, enabled: on })} size="sm" />
            <Button size="sm" icon={<RefreshCw className={clsx(syncing && 'animate-spin')} />} disabled={syncing} onClick={() => onSync(false)}>
              Sync
            </Button>
            <Menu
              trigger={({ toggle: t }) => (
                <IconButton label="Source actions" size="sm" onClick={t}>
                  <MoreHorizontal />
                </IconButton>
              )}
              items={[
                { label: 'Force full sync', icon: <RefreshCw />, onClick: () => onSync(true), hint: 'Re-read every file' },
                { label: 'Edit', icon: <Pencil />, onClick: onEdit },
                'divider',
                { label: 'Remove', icon: <Trash2 />, danger: true, onClick: remove },
              ]}
            />
          </div>
        )}
      </div>
      <div className="grid grid-cols-3 gap-px bg-zinc-800/60 text-center">
        {[
          ['Entities', src.entities, undefined],
          ['Conflicts', src.conflicts, src.conflicts ? 'text-amber-300' : undefined],
          ['Files', stats.files ?? '—', undefined],
        ].map(([label, value, tone]) => (
          <div key={label as string} className="bg-zinc-900 px-3 py-2.5">
            <div className={clsx('tabular text-lg font-semibold text-zinc-100', tone as string | undefined)}>{value as number | string}</div>
            <div className="text-[11px] text-zinc-500">{label as string}</div>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-2 px-4 py-3 text-xs text-zinc-400">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <span title={src.lastSyncAt ? formatDateTime(src.lastSyncAt) : undefined}>
            <span className="text-zinc-500">Last sync</span> {src.lastSyncAt ? relativeTime(src.lastSyncAt) : 'never'}
          </span>
          <span>
            <span className="text-zinc-500">Every</span> {intervalText(src.intervalMinutes)}
          </span>
          {src.lastCommit && (
            <a
              href={`${repoWebUrl(src)}/commit/${src.lastCommit}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-mono hover:text-accent-300"
            >
              <GitCommitHorizontal className="size-3.5" />
              {src.lastCommit.slice(0, 7)}
            </a>
          )}
          <span className="inline-flex items-center gap-1">
            <KeyRound className="size-3.5 text-zinc-500" />
            {src.hasToken ? 'Token stored' : 'Public, no token'}
          </span>
          {!/^https:\/\/api\.github\.com\/?$/.test(src.apiUrl) && <span className="font-mono text-zinc-500">{src.apiUrl}</span>}
        </div>
        {src.lastStatus === 'ok' && (stats.created || stats.updated || stats.removed) ? (
          <div className="text-zinc-500">
            Last change: {[stats.created && `${stats.created} created`, stats.updated && `${stats.updated} updated`, stats.removed && `${stats.removed} detached`].filter(Boolean).join(', ')}
          </div>
        ) : null}
        {src.lastStatus === 'error' && src.lastError && (
          <div className="flex items-start gap-1.5 rounded-md bg-rose-500/[0.07] px-2.5 py-2 text-rose-200 ring-1 ring-rose-500/20 ring-inset">
            <CircleAlert className="mt-px size-3.5 shrink-0" />
            <span className="break-words">{src.lastError}</span>
          </div>
        )}
        {warnings.length > 0 && (
          <details className="rounded-md bg-amber-500/[0.06] px-2.5 py-2 text-amber-200 ring-1 ring-amber-500/20 ring-inset">
            <summary className="flex cursor-pointer items-center gap-1.5">
              <TriangleAlert className="size-3.5" />
              {warnings.length} {warnings.length === 1 ? 'warning' : 'warnings'} from the last sync
            </summary>
            <ul className="mt-1.5 flex flex-col gap-0.5 pl-5 font-mono text-[11px] text-amber-200/90">
              {warnings.slice(0, 50).map((w, i) => (
                <li key={i} className="break-words">
                  {w}
                </li>
              ))}
            </ul>
          </details>
        )}
        {!warnings.length && stats.warnings ? <div className="text-amber-300/90">{stats.warnings} warnings in the last sync. Sync again to see them.</div> : null}
      </div>
    </Card>
  );
}

function ConflictRow({ c, canResolve }: { c: CatalogConflictRow; canResolve: boolean }) {
  const resolve = useResolveConflict(c.kind, c.name);
  return (
    <TR>
      <TD>
        <EntityLink entityRef={c.ref} className="font-medium" />
        {c.git && <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-600">{c.git.path}</div>}
      </TD>
      <TD className="text-zinc-300">{ENTITY_FIELD_LABELS[c.field as EntityField] ?? c.field}</TD>
      <TD className="max-w-[240px] font-mono text-xs break-words text-zinc-200">{showValue(c.local)}</TD>
      <TD className="max-w-[240px] font-mono text-xs break-words text-violet-200">
        {showValue(c.remote)}
        <div className="mt-0.5 font-sans text-[11px] text-zinc-600">{relativeTime(c.at)}</div>
      </TD>
      <TD className="text-right whitespace-nowrap">
        {canResolve && (
          <div className="inline-flex gap-1.5">
            <Button size="xs" variant="ghost" disabled={resolve.isPending} onClick={() => resolve.mutate({ field: c.field as EntityField, use: 'local' })}>
              Keep Opsvorn
            </Button>
            <Button size="xs" disabled={resolve.isPending} onClick={() => resolve.mutate({ field: c.field as EntityField, use: 'git' })}>
              Use git
            </Button>
          </div>
        )}
      </TD>
    </TR>
  );
}

function SourceEditor({ open, onClose, src }: { open: boolean; onClose: () => void; src: GitSource | null }) {
  const fid = useId();
  const [name, setName] = useState('');
  const [repo, setRepo] = useState('');
  const [branch, setBranch] = useState('main');
  const [path, setPath] = useState('');
  const [apiUrl, setApiUrl] = useState('https://api.github.com');
  const [token, setToken] = useState('');
  const [removeToken, setRemoveToken] = useState(false);
  const [every, setEvery] = useState('15');
  const [enabled, setEnabled] = useState(true);
  const save = useSaveGitSource(src?.id ?? null, () => onClose());

  useEffect(() => {
    if (!open) return;
    setName(src?.name ?? '');
    setRepo(src?.repo ?? '');
    setBranch(src?.branch ?? 'main');
    setPath(src?.path ?? '');
    setApiUrl(src?.apiUrl ?? 'https://api.github.com');
    setToken('');
    setRemoveToken(false);
    setEvery(String(src?.intervalMinutes ?? 15));
    setEnabled(src?.enabled ?? true);
  }, [open, src]);

  const cleanRepo = repo
    .trim()
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  const repoOk = REPO_RE.test(cleanRepo);
  const urlOk = (() => {
    try {
      return /^https?:$/.test(new URL(apiUrl.trim() || 'https://api.github.com').protocol);
    } catch {
      return false;
    }
  })();
  const intervals = INTERVALS.includes(Number(every)) ? INTERVALS : [...INTERVALS, Number(every)].sort((a, b) => a - b);
  // The server only sends a stored token to the host it was entered for.
  const tokenNeeded =
    !!src?.hasToken &&
    urlOk &&
    !token.trim() &&
    !removeToken &&
    new URL(apiUrl.trim() || 'https://api.github.com').origin !== new URL(src.apiUrl).origin;

  const submit = () => {
    if (!repoOk || !urlOk || tokenNeeded) return;
    const body: GitSourceInput = {
      name: name.trim() || cleanRepo,
      repo: cleanRepo,
      branch: branch.trim() || 'main',
      path: path.trim(),
      apiUrl: apiUrl.trim() || 'https://api.github.com',
      intervalMinutes: Number(every),
      enabled,
    };
    if (token.trim()) body.token = token.trim();
    else if (removeToken) body.token = null;
    save.mutate(body);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<GitBranch />}
      title={src ? `Edit ${src.name}` : 'Add a repository'}
      description="Opsvorn lists the repository tree through the GitHub API and reads every definition file under the path."
      footer={
        <>
          <Toggle checked={enabled} onChange={setEnabled} label="Sync on a schedule" size="sm" />
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!repoOk || !urlOk || tokenNeeded} onClick={submit}>
            {src ? 'Save' : 'Add and sync'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Repository" required htmlFor={`${fid}-repo`} hint="owner/name, or paste the repository URL." error={repo.trim() && !repoOk ? 'Use owner/name, e.g. acme/platform' : undefined}>
          <Input id={`${fid}-repo`} value={repo} onChange={(ev) => setRepo(ev.target.value)} placeholder="acme/platform" mono autoFocus={!src} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Branch" htmlFor={`${fid}-branch`}>
            <Input id={`${fid}-branch`} value={branch} onChange={(ev) => setBranch(ev.target.value)} placeholder="main" mono />
          </Field>
          <Field label="Path" htmlFor={`${fid}-path`} hint="Folder to read; blank for the whole repository.">
            <Input id={`${fid}-path`} value={path} onChange={(ev) => setPath(ev.target.value)} placeholder="services" mono />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor={`${fid}-name`} hint="Defaults to the repository.">
            <Input id={`${fid}-name`} value={name} onChange={(ev) => setName(ev.target.value)} maxLength={200} placeholder={cleanRepo || 'Platform services'} />
          </Field>
          <Field label="Sync every" htmlFor={`${fid}-int`}>
            <Select id={`${fid}-int`} value={every} onChange={(ev) => setEvery(ev.target.value)} options={intervals.map((m) => ({ value: String(m), label: m === 1440 ? '24 hours' : intervalText(m) }))} />
          </Field>
        </div>
        <Field
          label="Access token"
          htmlFor={`${fid}-token`}
          hint={src?.hasToken ? 'A token is stored (encrypted). Leave blank to keep it.' : 'Needed for private repositories: a fine-grained token with read-only Contents access.'}
          error={tokenNeeded ? 'The API host changed: enter the token again, or remove it' : undefined}
        >
          <Input
            id={`${fid}-token`}
            type="password"
            autoComplete="off"
            value={token}
            onChange={(ev) => {
              setToken(ev.target.value);
              if (ev.target.value) setRemoveToken(false);
            }}
            placeholder={src?.hasToken ? '•••••••• stored' : 'github_pat_…'}
            mono
          />
        </Field>
        {src?.hasToken && !token && <Checkbox checked={removeToken} onChange={setRemoveToken} label="Remove the stored token" />}
        <Field label="API URL" htmlFor={`${fid}-api`} hint="Change for GitHub Enterprise Server, e.g. https://github.example.com/api/v3." error={!urlOk ? 'Enter an http(s) URL' : undefined}>
          <Input id={`${fid}-api`} value={apiUrl} onChange={(ev) => setApiUrl(ev.target.value)} mono />
        </Field>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2.5 text-xs text-zinc-400">
          <Label className="mb-1">Files Opsvorn reads</Label>
          <span className="font-mono text-zinc-300">catalog-info.yaml</span>, <span className="font-mono text-zinc-300">entity.datadog.yaml</span> and{' '}
          <span className="font-mono text-zinc-300">service.datadog.yaml</span> (also .yml and .json), anywhere under the path. Entities removed from git stay in the catalog and become editable in Opsvorn.
        </div>
      </div>
    </Modal>
  );
}
