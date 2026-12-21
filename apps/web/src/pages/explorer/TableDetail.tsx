// One reference table or view: its columns, a preview of the rows and, for views, the query and
// refresh schedule.
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ChevronLeft, CircleAlert, Database, Pencil, Play, RefreshCw, Trash2, Upload } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { CodeBlock, DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Field, Input } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, ButtonLink, Card } from '../../components/ui';
import { ApiError, http } from '../../lib/api';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { explorerErrorText, KEY, useUserTable, useUserTables, type UserTable } from './api';
import { minutesText, useOwnerName } from './forms';
import { ResultGrid } from './ResultGrid';
import { ExplorerHeader, TypeTag } from './shared';
import { canEditTable, KindBadge, queryTableHref, UploadModal, ViewModal } from './Tables';

const PREVIEW_ROWS = 200;

export default function TableDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const user = useUser();
  const canWrite = useCan('responder');
  const q = useUserTable(id, PREVIEW_ROWS);
  const tables = useUserTables();
  const t = q.data;
  useDocumentTitle(t ? t.fullName : 'Table');
  const [editing, setEditing] = useState(false);
  const [uploading, setUploading] = useState(false);

  const refresh = useAction(() => http.post<UserTable>(`/explorer/tables/${id}/refresh`), {
    invalidate: [[KEY]],
    onSuccess: (r) => (r.lastError ? toast.error(`Refresh failed: ${r.lastError}`) : toast.success(`Refreshed: ${pluralize(r.rowCount, 'row')}`)),
  });
  const remove = useAction(() => http.del(`/explorer/tables/${id}`), {
    invalidate: [[KEY]],
    success: () => `Deleted ${t?.fullName ?? 'the table'}`,
    onSuccess: () => navigate('/explorer/tables'),
  });

  const columns = useMemo(() => t?.columns.map((c) => ({ name: c.name, type: c.type })) ?? [], [t?.columns]);

  if (!t) {
    return (
      <div>
        <ExplorerHeader tab="tables" />
        {q.error ? (
          q.error instanceof ApiError && q.error.status === 404 ? (
            <EmptyState
              icon={<Database />}
              title="Table not found"
              description="It may have been deleted or renamed."
              action={
                <ButtonLink to="/explorer/tables" icon={<ChevronLeft />}>
                  All tables and views
                </ButtonLink>
              }
            />
          ) : (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          )
        ) : (
          <LoadingState />
        )}
      </div>
    );
  }

  const editable = canWrite && canEditTable(user, t);
  const isView = t.schema === 'views';
  const askRemove = async () => {
    if (
      await confirmDialog({
        title: `Delete ${t.fullName}?`,
        message: 'Saved queries, reports and monitors that read it will fail until it is recreated.',
        confirmLabel: 'Delete',
        danger: true,
      })
    )
      remove.mutate();
  };

  return (
    <div>
      <ExplorerHeader tab="tables" />
      <Link to="/explorer/tables" className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
        <ChevronLeft className="size-3.5" /> Tables & views
      </Link>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-mono text-lg font-semibold break-all text-zinc-50">{t.fullName}</h2>
            <KindBadge table={t} />
          </div>
          {t.description && <p className="mt-1 max-w-3xl text-sm text-zinc-400">{t.description}</p>}
          <p className="mt-1 text-xs text-zinc-500">
            {formatNumber(t.rowCount)} rows · {pluralize(t.columns.length, 'column')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ButtonLink to={queryTableHref(t)} size="sm" variant="primary" icon={<Play />}>
            Query in editor
          </ButtonLink>
          {canWrite && isView && (
            <Button size="sm" icon={<RefreshCw className={clsx(refresh.isPending && 'animate-spin')} />} disabled={refresh.isPending} onClick={() => refresh.mutate()}>
              Refresh now
            </Button>
          )}
          {editable && !isView && (
            <Button size="sm" icon={<Upload />} onClick={() => setUploading(true)}>
              Upload new version
            </Button>
          )}
          {editable && (
            <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
          {editable && (
            <Button size="sm" variant="ghost" icon={<Trash2 />} className="hover:text-rose-300" onClick={() => void askRemove()}>
              Delete
            </Button>
          )}
        </div>
      </div>

      {isView && t.lastError && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/5 px-3 py-2.5 text-xs text-rose-200">
          <CircleAlert className="mt-px size-4 shrink-0 text-rose-400" />
          <div className="min-w-0">
            <p className="font-medium">The last refresh failed; the rows below are from the last successful refresh.</p>
            <p className="mt-0.5 break-words text-rose-300/80">{t.lastError}</p>
          </div>
        </div>
      )}

      <div className="mb-4 grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Card className="p-4">
          <h3 className="mb-3 text-sm font-semibold text-zinc-100">About</h3>
          <DescriptionList
            items={[
              ['Query as', <code className="font-mono text-xs text-zinc-200">{t.fullName}</code>],
              ['Owner', <Owner id={t.ownerId} />],
              ['Created', formatDateTime(t.createdAt)],
              isView
                ? ['Refreshes', `Every ${minutesText(t.refreshMinutes ?? 60)}`]
                : ['Uploaded', <RelativeTime value={t.updatedAt} />],
              isView && ['Last refresh', t.refreshedAt ? <RelativeTime value={t.refreshedAt} /> : 'Not yet'],
              isView && ['Next refresh', t.nextRefreshAt ? <RelativeTime value={t.nextRefreshAt} /> : '—'],
              isView && ['Time range', t.rangeMinutes ? `Last ${minutesText(t.rangeMinutes)} at each refresh` : "Each table's default window"],
              isView &&
                Object.keys(t.params ?? {}).length > 0 && [
                  'Parameters',
                  <span className="font-mono text-xs">
                    {Object.entries(t.params ?? {})
                      .map(([k, v]) => `${k} = ${v}`)
                      .join(', ')}
                  </span>,
                ],
            ]}
          />
        </Card>
        <Card className="p-4">
          <h3 className="mb-3 text-sm font-semibold text-zinc-100">Columns</h3>
          {t.columns.length ? (
            <div className="grid max-h-64 grid-cols-1 gap-x-6 gap-y-1 overflow-y-auto sm:grid-cols-2">
              {t.columns.map((c) => (
                <div key={c.name} className="flex items-center justify-between gap-3 border-b border-zinc-800/50 py-1">
                  <span className="truncate font-mono text-xs text-zinc-200">{c.name}</span>
                  <TypeTag type={c.type} />
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">No columns yet; the view has not been refreshed.</p>
          )}
        </Card>
      </div>

      {isView && t.sql && <CodeBlock className="mb-4" label="Query" code={t.sql} />}

      <Card>
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
          <h3 className="text-sm font-semibold text-zinc-100">Rows</h3>
          <span className="text-xs text-zinc-500">
            {t.rowCount > t.preview.length ? `First ${formatNumber(t.preview.length)} of ${formatNumber(t.rowCount)}` : pluralize(t.rowCount, 'row')}
          </span>
        </div>
        {t.preview.length ? (
          <ResultGrid columns={columns} rows={t.preview} height={420} className="border-0" />
        ) : (
          <EmptyState compact icon={<Database />} title="No rows" description={isView ? 'The query returned no rows at the last refresh.' : 'The file had a header and no rows.'} />
        )}
      </Card>

      {isView ? (
        <ViewModal open={editing} onClose={() => setEditing(false)} table={t} />
      ) : (
        <DetailsModal open={editing} onClose={() => setEditing(false)} table={t} />
      )}
      {!isView && <UploadModal open={uploading} onClose={() => setUploading(false)} tables={tables.data ?? []} replacing={t} />}
    </div>
  );
}

function Owner({ id }: { id: string | null }) {
  return <>{useOwnerName()(id)}</>;
}

/** Name and description of a reference table (its rows change by uploading a new version). */
function DetailsModal({ open, onClose, table }: { open: boolean; onClose: () => void; table: UserTable }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState(table.name);
  const [description, setDescription] = useState(table.description);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setName(table.name);
    setDescription(table.description);
    setError(null);
  }, [open, table]);
  const trimmed = name.trim();
  const nameError = trimmed && !/^[a-z][a-z0-9_]{0,62}$/.test(trimmed) ? 'Start with a letter; use lower-case letters, digits and underscores' : null;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const row = await http.patch<UserTable>(`/explorer/tables/${table.id}`, { name: trimmed, description });
      toast.success(`Saved ${row.fullName}`);
      void qc.invalidateQueries({ queryKey: [KEY] });
      onClose();
      if (row.id !== table.id) navigate(`/explorer/tables/${row.id}`);
    } catch (err) {
      setError(explorerErrorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Edit ${table.fullName}`}
      description={trimmed !== table.name ? 'Renaming breaks saved queries, reports and monitors that use the old name.' : undefined}
      footer={
        <>
          {error && <p className="mr-auto text-xs text-rose-300">{error}</p>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!trimmed || Boolean(nameError)} onClick={() => void submit()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Name" required error={nameError}>
          <Input value={name} mono onChange={(e) => setName(e.target.value.toLowerCase())} />
        </Field>
        <Field label="Description">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
