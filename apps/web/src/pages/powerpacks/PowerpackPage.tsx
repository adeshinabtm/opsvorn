// A powerpack: its widgets with live data, the dashboards that have it, and editing both a saved one
// and a new one (`/powerpacks/new`).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Ellipsis, LayoutGrid, LayoutTemplate, Pencil, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { MAX_POWERPACK_WIDGETS, renameVariableRefs, variableUsage, type Powerpack, type PowerpackInput, type TemplateVariable } from '@shared/dashboards';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime } from '../../components/data';
import { Menu } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, ButtonLink, Card, CardHeader, IconButton } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { powerpackKeys, powerpacksApi, usePowerpack, usePowerpacks } from '../dashboards/api';
import { useWidgetBoard } from '../dashboards/board';
import { ConflictDialog, DraftHeader, EditBar } from '../dashboards/draft-parts';
import { stableJson, useLeaveGuard, useSaveShortcut } from '../dashboards/editing';
import { useVariableSelection } from '../dashboards/lib';
import { VariableBar, VariableEditor } from '../dashboards/variables';
import type { WidgetContext } from '../dashboards/widgets';
import { AddToDashboardDialog, useDeletePowerpack } from './actions';

const REFRESH_MS = 30_000;
const NEW: PowerpackInput = { name: '', description: '', tags: [], variables: [], widgets: [] };
const back = { to: '/powerpacks', label: 'Powerpacks' };

const inputOf = ({ name, description, tags, variables, widgets }: PowerpackInput): PowerpackInput => ({ name, description, tags, variables, widgets });

export default function PowerpackPage() {
  const { id } = useParams();
  const canEdit = useCan('responder');
  const pack = usePowerpack(id === 'new' ? undefined : id);
  if (id === 'new' && canEdit) return <PowerpackView key="new" pack={null} />;
  if (pack.data) return <PowerpackView key={pack.data.id} pack={pack.data} />;
  if (id === 'new' || (pack.error instanceof ApiError && pack.error.status === 404))
    return (
      <Card className="mt-6">
        <EmptyState
          icon={<LayoutTemplate />}
          title={id === 'new' ? 'Only responders can make powerpacks' : 'Powerpack not found'}
          description={id === 'new' ? 'Ask an administrator of this workspace for the role.' : 'It may have been deleted, or the link is wrong.'}
          action={
            <ButtonLink to="/powerpacks" variant="primary">
              All powerpacks
            </ButtonLink>
          }
        />
      </Card>
    );
  if (pack.error) return <ErrorState error={pack.error} onRetry={() => void pack.refetch()} />;
  return <LoadingState label="Loading powerpack…" />;
}

function PowerpackView({ pack }: { pack: Powerpack | null }) {
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const qc = useQueryClient();
  const packs = usePowerpacks();
  const [params] = useSearchParams();
  /** The version editing started from goes with the save, so nobody's change is overwritten unseen. */
  const [edit, setEdit] = useState<{ base: Powerpack | null; draft: PowerpackInput } | null>(() =>
    !pack ? { base: null, draft: NEW } : canEdit && params.get('edit') !== null ? { base: pack, draft: inputOf(pack) } : null,
  );
  const [variablesOpen, setVariablesOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [conflict, setConflict] = useState<{ latest: Powerpack; draft: PowerpackInput } | null>(null);
  const shown = edit?.draft ?? pack ?? NEW;
  const range = useTimeRange('1h', { refreshMs: REFRESH_MS });
  const { values, setValues, followVariables } = useVariableSelection(shown.variables);
  const saved = edit?.base ? inputOf(edit.base) : NEW;
  const dirty = edit !== null && stableJson(edit.draft) !== stableJson(saved);
  const error = !edit ? null : !edit.draft.name.trim() ? 'Give the powerpack a name' : !edit.draft.widgets.length ? 'Add a widget first' : null;
  const suggestions = useMemo(() => [...new Set((packs.data ?? []).flatMap((p) => p.tags))].sort(), [packs.data]);
  useDocumentTitle(shown.name.trim() || (pack ? 'Powerpack' : 'New powerpack'));
  useLeaveGuard(dirty, 'powerpack');

  const ctx = useMemo<WidgetContext>(
    () => ({
      range: { from: range.from, to: range.to },
      values,
      variables: shown.variables,
      setVariables: setValues,
      onZoom: range.setAbsolute,
      syncId: `powerpack-${pack?.id ?? 'new'}`,
    }),
    [range.from, range.to, range.setAbsolute, values, shown.variables, setValues, pack?.id],
  );

  const current = () => edit?.draft ?? inputOf(shown);
  const commit = (draft: PowerpackInput) => setEdit((e) => ({ base: e ? e.base : pack, draft }));
  const startEdit = () => setEdit((e) => e ?? { base: pack, draft: inputOf(shown) });
  const board = useWidgetBoard({
    widgets: shown.widgets,
    variables: shown.variables,
    ctx,
    rangeLabel: range.label,
    editing: edit !== null,
    canEdit,
    noun: 'powerpack',
    limit: MAX_POWERPACK_WIDGETS,
    onChange: (widgets) => commit({ ...current(), widgets }),
    onStart: startEdit,
    onCancel: () => {
      if (pack && !dirty) setEdit(null);
    },
  });

  const applyVariables = (variables: TemplateVariable[], renames: Record<string, string>) => {
    const draft = current();
    commit({ ...draft, variables, widgets: renameVariableRefs(draft.widgets, renames) });
    setVariablesOpen(false);
    followVariables(variables, renames);
  };

  const save = useMutation({
    mutationFn: (v: { draft: PowerpackInput; base: Powerpack | null }) =>
      v.base ? powerpacksApi.update(v.base.id, { ...v.draft, updatedAt: v.base.updatedAt }) : powerpacksApi.create(v.draft),
    onSuccess: (next, v) => {
      qc.setQueryData(powerpackKeys.one(next.id), next);
      void qc.invalidateQueries({ queryKey: powerpackKeys.list });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      setConflict(null);
      setEdit(null);
      const on = v.base ? next.dashboards.length : 0;
      toast.success('Powerpack saved', on ? { description: `${pluralize(on, 'dashboard')} with it changed too.` } : undefined);
      if (!v.base) navigate(`/powerpacks/${next.id}`, { replace: true });
    },
    onError: async (err, v) => {
      if (v.base && err instanceof ApiError && err.status === 409) {
        try {
          const latest = await powerpacksApi.get(v.base.id);
          if (latest.updatedAt !== v.base.updatedAt) {
            setConflict({ latest, draft: v.draft });
            return;
          }
        } catch (e) {
          toast.error('Could not load the latest version', { description: errorMessage(e) });
          return;
        }
      }
      toast.error('Could not save the powerpack', { description: errorMessage(err) });
    },
  });
  const doSave = () => {
    if (!edit || error || save.isPending) return;
    save.mutate({ draft: { ...edit.draft, name: edit.draft.name.trim(), description: edit.draft.description.trim() }, base: edit.base });
  };
  const discard = async () => {
    if (
      dirty &&
      !(await confirmDialog({
        title: 'Discard your changes?',
        message: 'Everything you changed since you started editing is lost.',
        confirmLabel: 'Discard changes',
        cancelLabel: 'Keep editing',
        danger: true,
      }))
    )
      return;
    setEdit(null);
    board.clearFocus();
    if (!pack) navigate('/powerpacks');
  };
  useSaveShortcut(edit !== null, board.busy || variablesOpen || conflict !== null ? null : doSave);

  const remove = useDeletePowerpack((p) => {
    navigate('/powerpacks', { replace: true });
    qc.removeQueries({ queryKey: powerpackKeys.one(p.id) });
  });

  return (
    <>
      {edit && (
        <EditBar
          board={board}
          dirty={dirty}
          stale={edit.base !== null && pack !== null && edit.base.updatedAt !== pack.updatedAt}
          saving={save.isPending}
          error={error}
          onSave={doSave}
          onDiscard={() => void discard()}
        />
      )}
      {edit ? (
        <div className="mb-4 flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
          <DraftHeader
            noun="powerpack"
            name={edit.draft.name}
            description={edit.draft.description}
            tags={edit.draft.tags}
            error={dirty && !edit.draft.name.trim() ? error : null}
            suggestions={suggestions}
            onChange={(patch) => commit({ ...edit.draft, ...patch })}
          />
          <TimeRangePicker value={range} liveControl={false} />
        </div>
      ) : (
        pack && (
          <PageHeader
            icon={<LayoutTemplate />}
            title={pack.name}
            description={pack.description || undefined}
            back={back}
            meta={
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-zinc-500">
                {pack.tags.map((t) => (
                  <Badge key={t}>{t}</Badge>
                ))}
                <span>{pluralize(pack.widgets.length, 'widget')}</span>
                <span>
                  Updated <RelativeTime value={pack.updatedAt} />
                </span>
                {pack.createdBy && <span>Created by {pack.createdBy.name}</span>}
              </span>
            }
            actions={
              <>
                <TimeRangePicker value={range} liveControl={false} />
                {canEdit && (
                  <>
                    <Button icon={<Pencil />} onClick={startEdit}>
                      Edit
                    </Button>
                    <Button variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
                      Add to a dashboard
                    </Button>
                    <Menu
                      items={[{ label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void remove(pack, pack.dashboards.length) }]}
                      trigger={({ open, toggle }) => (
                        <IconButton label="More actions" variant="secondary" onClick={toggle} aria-expanded={open} aria-haspopup="menu">
                          <Ellipsis />
                        </IconButton>
                      )}
                    />
                  </>
                )}
              </>
            }
          />
        )
      )}

      <VariableBar className="mb-4" variables={shown.variables} values={values} range={ctx.range} onChange={setValues} onEdit={edit ? () => setVariablesOpen(true) : undefined} />
      {edit && edit.base && edit.base.dashboards.length > 0 && (
        <p className="mb-4 text-xs text-zinc-500">
          Saving also changes {edit.base.dashboards.length === 1 ? `the dashboard “${edit.base.dashboards[0]!.title}”` : `the ${edit.base.dashboards.length} dashboards that have this powerpack`}.
        </p>
      )}
      {board.grid}
      {board.dialogs}

      {pack && !edit && (
        <Card className="mt-6">
          <CardHeader title="Dashboards" description={pack.dashboards.length ? 'They show the widgets above.' : undefined} />
          {pack.dashboards.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {pack.dashboards.map((d) => (
                <li key={d.id}>
                  <Link to={`/dashboards/${d.id}`} className="focus-ring flex items-center gap-2.5 px-4 py-2.5 text-[13px] text-zinc-200 transition-colors hover:bg-zinc-800/40">
                    <LayoutGrid className="size-3.5 text-zinc-500" />
                    {d.title}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<LayoutGrid />} title="Not on a dashboard yet" description={canEdit ? 'Add it to one, and say there what its variables stand for.' : undefined} />
          )}
        </Card>
      )}

      {variablesOpen && edit && (
        <VariableEditor variables={edit.draft.variables} usage={variableUsage(edit.draft.widgets)} onClose={() => setVariablesOpen(false)} onApply={applyVariables} />
      )}
      {adding && pack && <AddToDashboardDialog pack={pack} onClose={() => setAdding(false)} />}
      {conflict && edit?.base && (
        <ConflictDialog
          noun="powerpack"
          latest={conflict.latest}
          mine={conflict.draft}
          saving={save.isPending}
          onClose={() => setConflict(null)}
          onReload={() => {
            qc.setQueryData(powerpackKeys.one(conflict.latest.id), conflict.latest);
            setConflict(null);
            setEdit(null);
            toast.info('Loaded the latest version');
          }}
          onOverwrite={() => save.mutate({ draft: conflict.draft, base: conflict.latest })}
        />
      )}
    </>
  );
}
