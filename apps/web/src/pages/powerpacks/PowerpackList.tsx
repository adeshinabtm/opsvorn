import { Ellipsis, LayoutGrid, LayoutTemplate, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { PowerpackSummary } from '@shared/dashboards';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { usePowerpacks } from '../dashboards/api';
import { PowerpackFacts, WidgetTypeIcons } from '../dashboards/group-dialogs';
import { AddToDashboardDialog, useDeletePowerpack } from './actions';

export default function PowerpackList() {
  useDocumentTitle('Powerpacks');
  const canEdit = useCan('responder');
  const packs = usePowerpacks();
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState<PowerpackSummary | null>(null);
  const q = params.get('q') ?? '';
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (packs.data ?? []).filter((p) => {
    const text = [p.name, p.description, p.createdBy?.name ?? '', ...p.tags].join('\n').toLowerCase();
    return terms.every((t) => text.includes(t));
  });
  const newButton = canEdit && (
    <ButtonLink to="/powerpacks/new" variant="primary" icon={<Plus />}>
      New powerpack
    </ButtonLink>
  );
  return (
    <>
      <PageHeader
        icon={<LayoutTemplate />}
        title="Powerpacks"
        description="Groups of widgets made once and used on many dashboards. Change the powerpack, and every dashboard with it follows."
        back={{ to: '/dashboards', label: 'Dashboards' }}
        actions={newButton}
      />
      {packs.isPending ? (
        <LoadingState />
      ) : packs.error ? (
        <ErrorState error={packs.error} onRetry={() => void packs.refetch()} />
      ) : !packs.data.length ? (
        <Card>
          <EmptyState
            icon={<LayoutTemplate />}
            title="No powerpacks yet"
            description="Teams look at the same few charts for every database, queue or service. Put them in a powerpack, with a variable for what differs. On any dashboard, a group can be saved as one from its menu."
            action={newButton}
          />
        </Card>
      ) : (
        <>
          <SearchInput
            className="mb-4 max-w-sm"
            value={q}
            placeholder="Search powerpacks"
            onChange={(value) =>
              setParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  if (value) next.set('q', value);
                  else next.delete('q');
                  return next;
                },
                { replace: true },
              )
            }
          />
          {shown.length ? (
            <ul className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
              {shown.map((p) => (
                <PowerpackCard key={p.id} pack={p} canEdit={canEdit} onAdd={() => setAdding(p)} />
              ))}
            </ul>
          ) : (
            <Card>
              <EmptyState
                compact
                icon={<LayoutTemplate />}
                title="No powerpack matches"
                action={<Button onClick={() => setParams({}, { replace: true })}>Clear the search</Button>}
              />
            </Card>
          )}
        </>
      )}
      {adding && <AddToDashboardDialog pack={adding} onClose={() => setAdding(null)} />}
    </>
  );
}

function PowerpackCard({ pack, canEdit, onAdd }: { pack: PowerpackSummary; canEdit: boolean; onAdd: () => void }) {
  const navigate = useNavigate();
  const remove = useDeletePowerpack();
  return (
    <li className="relative flex flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-900 p-4 shadow-xs transition-colors hover:border-zinc-700">
      <div className="flex items-start gap-2">
        <Link to={`/powerpacks/${pack.id}`} className="focus-ring min-w-0 flex-1 truncate rounded text-[13px] font-medium text-zinc-100 after:absolute after:inset-0">
          {pack.name}
        </Link>
        {canEdit && (
          <span className="relative z-[1] -mt-1 -mr-1">
            <Menu
              items={[
                { label: 'Add to a dashboard', icon: <LayoutGrid />, onClick: onAdd },
                { label: 'Edit', icon: <Pencil />, onClick: () => navigate(`/powerpacks/${pack.id}?edit=1`) },
                'divider',
                { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void remove(pack, pack.dashboardCount) },
              ]}
              trigger={({ open, toggle }) => (
                <IconButton size="sm" label={`Actions for ${pack.name}`} onClick={toggle} aria-expanded={open} aria-haspopup="menu">
                  <Ellipsis />
                </IconButton>
              )}
            />
          </span>
        )}
      </div>
      {pack.description && <p className="line-clamp-2 text-xs leading-relaxed text-zinc-500">{pack.description}</p>}
      <div className="mt-auto flex flex-col gap-2 pt-1">
        <PowerpackFacts pack={pack} />
        <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
          <WidgetTypeIcons types={pack.widgetTypes} />
          <span className="truncate">
            Updated <RelativeTime value={pack.updatedAt} />
            {pack.createdBy && ` · ${pack.createdBy.name}`}
          </span>
        </div>
      </div>
    </li>
  );
}
