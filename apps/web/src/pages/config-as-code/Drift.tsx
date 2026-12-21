import { ExternalLink, FileCode2, MoreHorizontal, RotateCcw, ScanSearch, ShieldCheck, Unlink } from 'lucide-react';
import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import { CopyAsYamlModal } from '../../components/ManagedByCode';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Select, Toggle } from '../../components/form';
import { Menu, type MenuItem } from '../../components/overlay';
import { Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { gitopsApi, useDrift, useSources, type DriftItem } from './api';
import { useSyncSource } from './actions';
import { CommitChip, DiffView, DriftBadge, KindIcon, originLabel, resourceHref, useGoToTab, useParam } from './parts';

const keyOf = (i: { kind: string; resourceId: string }) => `${i.kind}/${i.resourceId}`;

export function DriftTab() {
  const [sourceId, setSourceId] = useParam('sourceId');
  const [all, setAll] = useParam('all');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [yamlFor, setYamlFor] = useState<DriftItem | null>(null);
  const goTo = useGoToTab();
  const canCheck = useCan('responder');
  const isAdmin = useCan('admin');
  const sources = useSources();
  const q = useDrift({ sourceId: sourceId || undefined, all: all === '1' });
  const sync = useSyncSource();
  const check = useAction(() => gitopsApi.checkDrift({ sourceId: sourceId === 'manual' ? null : sourceId || undefined }), {
    invalidate: [['gitops']],
    onSuccess: ({ result }) => {
      if (result.error) return void toast.error('Drift check failed', { description: result.error });
      const bad = result.drifted + result.missing;
      const parts = [result.drifted && `${result.drifted} drifted`, result.missing && `${result.missing} deleted outside code`, result.errors && `${result.errors} failed`].filter(Boolean);
      const title = `Checked ${result.checked} resource${result.checked === 1 ? '' : 's'}`;
      if (bad || result.errors) toast.alert(title, { description: parts.join(', ') });
      else toast.success(title, { description: 'Everything matches the code.' });
    },
  });
  const release = useAction((i: DriftItem) => gitopsApi.releaseResource(i.kind, i.name), {
    invalidate: [['gitops']],
    success: (_d, i) => `${i.kind} ${i.name} is no longer managed by code`,
  });

  const items = q.data?.items ?? [];
  const summary = q.data?.summary;
  const sourceOptions = [
    { value: '', label: 'All sources' },
    { value: 'manual', label: 'Editor, CLI and API' },
    ...(sources.data?.sources ?? []).map((s) => ({ value: s.id, label: s.name })),
  ];

  const menuFor = (i: DriftItem): MenuItem[] => {
    const href = resourceHref(i.kind, i.resourceId);
    const canRelease = i.sourceId ? isAdmin : canCheck;
    const out: MenuItem[] = [];
    if (href && i.status !== 'missing') out.push({ label: 'Open', icon: <ExternalLink />, href });
    if (i.sourceId)
      out.push({
        label: i.status === 'missing' ? 'Recreate from code' : 'Revert to code',
        icon: <RotateCcw />,
        disabled: !canCheck || i.status === 'in_sync',
        hint: 'force sync',
        onClick: async () => {
          const ok = await confirmDialog({
            title: `Re-apply ${i.sourceName ?? 'the source'}?`,
            message: `A forced sync applies the documents of ${i.sourceName ?? 'the source'} again, which reverts every change made outside code to its resources${i.status === 'missing' ? ' and recreates deleted ones' : ''}. Sources that need approval create a plan instead.`,
            confirmLabel: 'Force sync',
          });
          if (ok) sync.mutate({ id: i.sourceId!, name: i.sourceName ?? 'source', force: true });
        },
      });
    if (i.status !== 'missing') out.push({ label: 'Copy live state as YAML', icon: <FileCode2 />, onClick: () => setYamlFor(i) });
    out.push('divider', {
      label: 'Stop managing',
      icon: <Unlink />,
      danger: true,
      disabled: !canRelease,
      hint: canRelease ? undefined : i.sourceId ? 'admin' : 'responder',
      onClick: async () => {
        const ok = await confirmDialog({
          title: `Stop managing ${i.name}?`,
          message: `The ${i.kind} is kept as it is and is no longer checked for drift. ${i.sourceId ? 'If the document is still in the repository, the next sync manages it again.' : 'Applying its document again manages it again.'}`,
          confirmLabel: 'Stop managing',
          danger: true,
        });
        if (ok) release.mutate(i);
      },
    });
    return out;
  };

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Stat label="Managed by code" value={summary?.total ?? '—'} icon={<FileCode2 />} />
        <Stat label="In sync" value={summary?.in_sync ?? '—'} tone={summary?.in_sync ? 'emerald' : 'neutral'} />
        <Stat label="Drifted" value={summary?.drifted ?? '—'} tone={summary?.drifted ? 'amber' : 'neutral'} sub="changed outside code" />
        <Stat label="Deleted outside code" value={summary?.missing ?? '—'} tone={summary?.missing ? 'rose' : 'neutral'} />
        <Stat
          label="Check failed"
          value={summary?.error ?? '—'}
          tone={summary?.error ? 'rose' : 'neutral'}
          sub={
            summary?.lastCheckedAt ? (
              <>
                last check <RelativeTime value={summary.lastCheckedAt} />
              </>
            ) : (
              'not checked yet'
            )
          }
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Select value={sourceId} onChange={(e) => setSourceId(e.target.value)} options={sourceOptions} className="w-56" />
        <Toggle size="sm" checked={all === '1'} onChange={(v) => setAll(v ? '1' : null)} label="Show resources in sync" />
        <span className="ml-auto text-xs text-zinc-500">Checked every 10 minutes and after each apply.</span>
        <Button
          size="sm"
          icon={<ScanSearch />}
          loading={check.isPending}
          disabled={!canCheck}
          title={canCheck ? 'Compare every managed resource with the state last applied from code' : 'Needs the responder role'}
          onClick={() => check.mutate()}
        >
          Check now
        </Button>
      </div>

      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        summary && summary.total === 0 ? (
          <EmptyState
            icon={<FileCode2 />}
            title="Nothing is managed by code yet"
            description="Connect a Git repository or apply documents from the editor; Opsvorn then reports every change made to those resources outside code."
            action={
              <div className="flex gap-2">
                {isAdmin && (
                  <Button size="sm" variant="primary" onClick={() => goTo('sources', { new: '1' })}>
                    Add a source
                  </Button>
                )}
                <Button size="sm" onClick={() => goTo('editor')}>
                  Open the editor
                </Button>
              </div>
            }
          />
        ) : (
          <EmptyState
            icon={<ShieldCheck />}
            title="No drift"
            description={sourceId ? 'Every resource from this source matches its code.' : 'Every managed resource matches the state last applied from code.'}
          />
        )
      ) : (
        <Table>
          <THead>
            <TH>Resource</TH>
            <TH>Managed by</TH>
            <TH>Status</TH>
            <TH>Changes</TH>
            <TH>Checked</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {items.map((i) => {
              const k = keyOf(i);
              const open = expanded === k;
              return (
                <Fragment key={k}>
                  <TR onClick={() => setExpanded(open ? null : k)} selected={open}>
                    <TD>
                      <div className="flex items-center gap-2">
                        <KindIcon kind={i.kind} />
                        <span className="font-medium text-zinc-100">{i.name}</span>
                        <span className="text-[11px] text-zinc-500">{i.kind}</span>
                      </div>
                      {i.path && <div className="mt-0.5 pl-5.5 font-mono text-[11px] text-zinc-500">{i.path}</div>}
                    </TD>
                    <TD>
                      {i.sourceId ? (
                        <Link
                          to={`/config-as-code?tab=sources&source=${i.sourceId}`}
                          onClick={(e) => e.stopPropagation()}
                          className="text-zinc-200 hover:text-accent-200"
                        >
                          {i.sourceName ?? 'source'}
                        </Link>
                      ) : (
                        <span className="text-zinc-300">{originLabel(i.origin)}</span>
                      )}
                      {i.commit && (
                        <div className="mt-0.5">
                          <CommitChip commit={i.commit} />
                        </div>
                      )}
                    </TD>
                    <TD>
                      <DriftBadge status={i.status} />
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      {i.status === 'drifted' ? `${i.drift.length} field${i.drift.length === 1 ? '' : 's'}` : i.status === 'missing' ? 'deleted' : i.status === 'error' ? 'see error' : '—'}
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      <RelativeTime value={i.checkedAt} fallback="never" />
                    </TD>
                    <TD onClick={(e) => e.stopPropagation()}>
                      <Menu
                        width="w-64"
                        items={menuFor(i)}
                        trigger={({ toggle }) => (
                          <IconButton label="Actions" size="sm" variant="ghost" onClick={toggle}>
                            <MoreHorizontal />
                          </IconButton>
                        )}
                      />
                    </TD>
                  </TR>
                  {open && (
                    <tr className="border-b border-zinc-800/50 bg-zinc-950/30">
                      <td colSpan={6} className="px-4 py-3">
                        {i.status === 'error' ? (
                          <p className="text-xs text-rose-300">{i.error ?? 'The check failed.'}</p>
                        ) : i.status === 'missing' ? (
                          <p className="text-xs text-zinc-400">
                            This {i.kind} was deleted outside code. {i.sourceId ? 'Force sync the source to recreate it, or remove its document from the repository.' : 'Apply its document again to recreate it, or stop managing it.'}
                          </p>
                        ) : (
                          <DiffView
                            entries={i.drift}
                            beforeLabel="Applied from code"
                            afterLabel="Live now"
                            empty="This resource matches the state last applied from code."
                          />
                        )}
                        {i.status === 'drifted' && (
                          <p className="mt-2 text-[11px] text-zinc-500">
                            Keep the change by updating the document in code (copy the live state as YAML), or revert it by applying the code again.
                          </p>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </Table>
      )}
      {yamlFor && <CopyAsYamlModal open kind={yamlFor.kind} id={yamlFor.resourceId} name={yamlFor.name} onClose={() => setYamlFor(null)} />}
    </div>
  );
}
