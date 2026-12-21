import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { ChevronDown, ChevronRight, Download, FileCode2, GitBranch } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../lib/api';
import { relativeTime } from '../lib/format';
import { exportUrl, gitopsApi, type ManagedInfo, type ManagedListItem } from '../pages/config-as-code/api';
import { CommitChip, DiffView, DriftBadge, originLabel } from '../pages/config-as-code/parts';
import { CopyButton, ErrorState, LoadingState } from './data';
import { Modal } from './overlay';
import { Badge, Button, ExternalA, buttonClass } from './ui';

// Config-as-code hooks and widgets for resource pages. Mount <ManagedByCode kind="Monitor" id={monitor.id} /> on a
// detail page, <ManagedByCodeBadge kind="Monitor" id={row.id} /> in a list and <CopyAsYamlButton kind="Monitor" id={id} />
// in a page header. Kinds are the gitops kind names (Monitor, SLO, Schedule, EscalationPolicy, StatusPage, …).

/** Whether a resource is managed by code. Resolves to null for roles that can't read the kind. */
export function useManagedByCode(kind: string, id: string | null | undefined) {
  return useQuery({
    queryKey: ['gitops', 'managed', kind, id],
    queryFn: async (): Promise<ManagedInfo | null> => {
      try {
        return await gitopsApi.managed(kind, id!);
      } catch (err) {
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return null;
        throw err;
      }
    },
    enabled: Boolean(id),
    retry: false,
    staleTime: 30_000,
  });
}

/** The managed resources of one kind, by resource id (one request for a whole list page). */
export function useManagedResources(kind: string) {
  return useQuery({
    queryKey: ['gitops', 'managed', kind],
    queryFn: async (): Promise<Map<string, ManagedListItem>> => {
      try {
        const { items } = await gitopsApi.managedList(kind);
        return new Map(items.map((i) => [i.resourceId, i]));
      } catch (err) {
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return new Map();
        throw err;
      }
    },
    retry: false,
    staleTime: 30_000,
  });
}

/** Banner for detail pages: where the resource is defined, and its drift from the code. */
export function ManagedByCode({ kind, id, className }: { kind: string; id: string | null | undefined; className?: string }) {
  const q = useManagedByCode(kind, id);
  const [open, setOpen] = useState(false);
  const info = q.data;
  if (!info?.managed) return null;
  const drift = info.drift && info.drift.status !== 'in_sync' ? info.drift : null;
  return (
    <div
      className={clsx(
        'rounded-lg border px-4 py-3',
        drift ? 'border-amber-500/30 bg-amber-500/[0.05]' : 'border-accent-500/25 bg-accent-500/[0.05]',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[13px]">
        <FileCode2 className={clsx('size-4 shrink-0', drift ? 'text-amber-300' : 'text-accent-300')} />
        <span className="font-medium text-zinc-100">Managed by code</span>
        <span className="text-zinc-400">
          {info.source ? (
            <>
              from{' '}
              <Link to={`/config-as-code?tab=sources&source=${info.source.id}`} className="text-zinc-200 hover:text-accent-200">
                {info.source.name}
              </Link>
            </>
          ) : (
            <>applied with {originLabel(info.origin)}</>
          )}
        </span>
        {info.path &&
          (info.fileUrl ? (
            <ExternalA href={info.fileUrl} className="font-mono text-xs">
              {info.path}
            </ExternalA>
          ) : (
            <span className="font-mono text-xs text-zinc-400">{info.path}</span>
          ))}
        <CommitChip commit={info.commit} href={info.commitUrl} />
        {info.appliedAt && (
          <span className="text-xs text-zinc-500">
            applied {relativeTime(info.appliedAt)}
            {info.appliedBy ? ` by ${info.appliedBy.name}` : ''}
          </span>
        )}
        <span className="ml-auto flex items-center gap-2">
          <DriftBadge status={drift?.status} />
          {info.fileUrl && (
            <a href={info.fileUrl} target="_blank" rel="noreferrer" className={buttonClass('ghost', 'xs')}>
              <GitBranch className="size-3.5" />
              Edit in Git
            </a>
          )}
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-zinc-500">
        {drift
          ? drift.status === 'missing'
            ? 'The last drift check could not find this resource. '
            : drift.status === 'error'
              ? `The last drift check failed: ${drift.error ?? 'unknown error'}. `
              : 'Someone changed this resource outside code. The next apply from code overwrites the change, so make it in the documents too. '
          : 'Change it in the documents; edits made here are reported as drift and overwritten by the next apply. '}
        <Link to="/config-as-code?tab=drift" className="text-zinc-400 hover:text-accent-200">
          Drift report
        </Link>
      </p>
      {drift && drift.entries.length > 0 && (
        <div className="mt-2">
          <button type="button" onClick={() => setOpen((v) => !v)} className="flex cursor-pointer items-center gap-1 text-xs text-amber-200/90 hover:text-amber-100">
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            {drift.entries.length} field{drift.entries.length === 1 ? '' : 's'} changed
          </button>
          {open && <DiffView entries={drift.entries} beforeLabel="Applied from code" afterLabel="Live now" className="mt-2" />}
        </div>
      )}
    </div>
  );
}

/** Small "Code" badge for list rows. */
export function ManagedByCodeBadge({ kind, id }: { kind: string; id: string }) {
  const q = useManagedResources(kind);
  const item = q.data?.get(id);
  if (!item) return null;
  const drifted = item.driftStatus === 'drifted' || item.driftStatus === 'missing';
  return (
    <Badge
      tone={drifted ? 'amber' : 'accent'}
      icon={<FileCode2 />}
      title={`Managed by code (${item.sourceName ?? originLabel(item.origin)})${drifted ? ', drifted' : ''}`}
    >
      {drifted ? 'Drifted' : 'Code'}
    </Badge>
  );
}

/** The YAML document of one resource, to copy into a repository. */
export function CopyAsYamlModal({ kind, id, name, open, onClose }: { kind: string; id: string; name?: string; open: boolean; onClose: () => void }) {
  const query = { kinds: kind, resources: `${kind}/${id}`, dependencies: false };
  const q = useQuery({ queryKey: ['gitops', 'export-one', kind, id], queryFn: () => gitopsApi.exportYaml(query), enabled: open, retry: false });
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<FileCode2 />}
      title={`${name ?? kind} as YAML`}
      description="Commit this document to manage the resource from Git. Secrets are replaced by references."
      footer={
        <>
          <a href={exportUrl({ ...query, format: 'yaml', download: true })} className={clsx(buttonClass('ghost', 'md'), 'mr-auto')} download>
            <Download className="size-4" />
            Download
          </a>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          {q.data && <CopyButton text={q.data} label="Copy YAML" />}
        </>
      }
    >
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <pre className="max-h-[60vh] overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/70 p-3 font-mono text-xs leading-relaxed whitespace-pre text-zinc-300">
          {q.data}
        </pre>
      )}
    </Modal>
  );
}

export function CopyAsYamlButton({ kind, id, name, size = 'sm' }: { kind: string; id: string; name?: string; size?: 'xs' | 'sm' | 'md' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size={size} icon={<FileCode2 />} onClick={() => setOpen(true)}>
        Copy as YAML
      </Button>
      {open && <CopyAsYamlModal kind={kind} id={id} name={name} open onClose={() => setOpen(false)} />}
    </>
  );
}
