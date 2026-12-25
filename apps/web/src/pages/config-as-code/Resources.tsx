import { Boxes, ExternalLink, FileCode2, MoreHorizontal, Trash2, Unlink } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { CopyAsYamlModal } from '../../components/ManagedByCode';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { Menu, type MenuItem } from '../../components/overlay';
import { IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { gitopsApi, useKinds, useResources, type ResourceRow, type Role } from './api';
import { DriftBadge, KindIcon, originLabel, resourceHref, useParam } from './parts';

type ManagedFilter = 'all' | 'managed' | 'unmanaged';
const RANK: Record<Role, number> = { viewer: 0, responder: 1, admin: 2 };

export function ResourcesTab() {
  const [kind, setKind] = useParam('kind');
  const [managed, setManaged] = useParam('managed', 'all');
  const [search, setSearch] = useState('');
  const [yamlFor, setYamlFor] = useState<ResourceRow | null>(null);
  const isResponder = useCan('responder');
  const isAdmin = useCan('admin');
  const role: Role = isAdmin ? 'admin' : isResponder ? 'responder' : 'viewer';
  const kinds = useKinds();
  const q = useResources(kind || undefined);
  const kindInfo = useMemo(() => new Map((kinds.data?.kinds ?? []).map((k) => [k.kind, k])), [kinds.data]);

  const release = useAction((r: ResourceRow) => gitopsApi.releaseResource(r.kind, r.name), {
    invalidate: [['gitops']],
    success: (_d, r) => `${r.kind} ${r.name} is no longer managed by code`,
  });
  const remove = useAction((r: ResourceRow) => gitopsApi.deleteResource(r.kind, r.name, Boolean(r.sourceId)), {
    invalidate: () => [['gitops']],
    success: (_d, r) => `Deleted ${r.kind} ${r.display}`,
  });

  const all = q.data?.items ?? [];
  const needle = search.trim().toLowerCase();
  const items = all.filter(
    (r) =>
      (managed === 'all' || (managed === 'managed') === r.managed) &&
      (!needle || r.display.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle) || r.kind.toLowerCase().includes(needle)),
  );
  const managedCount = all.filter((r) => r.managed).length;

  const menuFor = (r: ResourceRow): MenuItem[] => {
    const href = resourceHref(r.kind, r.id);
    const writeRole = kindInfo.get(r.kind)?.writeRole ?? 'admin';
    const canWrite = RANK[role] >= RANK[writeRole];
    const canDelete = canWrite && (!r.sourceId || isAdmin);
    const canRelease = r.sourceId ? isAdmin : isResponder;
    const out: MenuItem[] = [];
    if (href && !r.missing) out.push({ label: 'Open', icon: <ExternalLink />, href });
    if (!r.missing) out.push({ label: 'Copy as YAML', icon: <FileCode2 />, onClick: () => setYamlFor(r) });
    if (r.managed)
      out.push({
        label: 'Stop managing',
        icon: <Unlink />,
        disabled: !canRelease,
        hint: canRelease ? undefined : r.sourceId ? 'admin' : 'responder',
        onClick: async () => {
          const ok = await confirmDialog({
            title: `Stop managing ${r.display}?`,
            message: `The ${r.kind} is kept as it is and is no longer checked for drift. ${r.sourceId ? 'If its document is still in the repository, the next sync manages it again.' : 'Applying its document again manages it again.'}`,
            confirmLabel: 'Stop managing',
          });
          if (ok) release.mutate(r);
        },
      });
    out.push('divider', {
      label: r.missing ? 'Forget' : 'Delete',
      icon: <Trash2 />,
      danger: true,
      disabled: !canDelete,
      hint: canDelete ? undefined : r.sourceId ? 'admin' : writeRole,
      onClick: async () => {
        const ok = await confirmDialog({
          title: r.missing ? `Forget ${r.display}?` : `Delete ${r.kind} ${r.display}?`,
          message: r.missing
            ? 'The resource no longer exists; this removes its config-as-code record.'
            : r.sourceId
              ? `It is managed by the Git source ${r.sourceName ?? ''}. Remove its document from the repository too, or the next sync creates it again.`
              : 'The resource is deleted for everyone. This cannot be undone.',
          confirmLabel: r.missing ? 'Forget' : 'Delete',
          danger: true,
          typeToConfirm: r.missing ? undefined : r.name,
        });
        if (ok) remove.mutate(r);
      },
    });
    return out;
  };

  const kindOptions = [{ value: '', label: 'All kinds' }, ...(kinds.data?.kinds ?? []).map((k) => ({ value: k.kind, label: k.kind }))];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={kind} onChange={(e) => setKind(e.target.value)} options={kindOptions} className="w-52" />
        <SegmentedControl<ManagedFilter>
          size="sm"
          value={(['all', 'managed', 'unmanaged'].includes(managed) ? managed : 'all') as ManagedFilter}
          onChange={(v) => setManaged(v)}
          options={[
            { value: 'all', label: 'All', count: all.length },
            { value: 'managed', label: 'Managed by code', count: managedCount },
            { value: 'unmanaged', label: 'Not managed', count: all.length - managedCount },
          ]}
        />
        <SearchInput value={search} onChange={setSearch} placeholder="Search resources" className="ml-auto sm:w-64" />
      </div>
      {(q.data?.errors.length ?? 0) > 0 && (
        <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.05] px-3 py-2 text-xs text-amber-200/90">
          Some kinds could not be read: {q.data!.errors.map((e) => `${e.kind} (${e.error})`).join('; ')}
        </p>
      )}
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Boxes />}
          title={all.length ? 'No matching resources' : 'No resources'}
          description={all.length ? 'Change the filters or the search.' : 'Resources you create in Opsvorn or apply from code are listed here.'}
        />
      ) : (
        <Table>
          <THead>
            <TH>Resource</TH>
            <TH>Kind</TH>
            <TH>Document name</TH>
            <TH>Managed by</TH>
            <TH>Drift</TH>
            <TH>Applied</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {items.map((r) => {
              const href = !r.missing ? resourceHref(r.kind, r.id) : null;
              return (
                <TR key={`${r.kind}/${r.id}`}>
                  <TD>
                    <div className="flex items-center gap-2">
                      <KindIcon kind={r.kind} />
                      {href ? (
                        <Link to={href} className="font-medium text-zinc-100 hover:text-accent-200">
                          {r.display}
                        </Link>
                      ) : (
                        <span className="font-medium text-zinc-100">{r.display}</span>
                      )}
                    </div>
                  </TD>
                  <TD className="text-xs text-zinc-400">{r.kind}</TD>
                  <TD className="font-mono text-[11px] text-zinc-400">{r.name}</TD>
                  <TD>
                    {!r.managed ? (
                      <span className="text-xs text-zinc-600">Not managed</span>
                    ) : r.sourceId ? (
                      <div>
                        <Link to={`/config-as-code?tab=sources&source=${r.sourceId}`} className="text-zinc-200 hover:text-accent-200">
                          {r.sourceName ?? 'source'}
                        </Link>
                        {r.path && <div className="font-mono text-[11px] text-zinc-500">{r.path}</div>}
                      </div>
                    ) : (
                      <span className="text-zinc-300">{originLabel(r.origin)}</span>
                    )}
                  </TD>
                  <TD>{r.missing ? <DriftBadge status="missing" /> : <DriftBadge status={r.driftStatus} />}</TD>
                  <TD className="text-xs text-zinc-400">
                    <RelativeTime value={r.appliedAt} />
                  </TD>
                  <TD>
                    <Menu
                      width="w-56"
                      items={menuFor(r)}
                      trigger={({ toggle }) => (
                        <IconButton label="Actions" size="sm" variant="ghost" onClick={toggle}>
                          <MoreHorizontal />
                        </IconButton>
                      )}
                    />
                  </TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      )}
      {yamlFor && <CopyAsYamlModal open kind={yamlFor.kind} id={yamlFor.id} name={yamlFor.display} onClose={() => setYamlFor(null)} />}
    </div>
  );
}
