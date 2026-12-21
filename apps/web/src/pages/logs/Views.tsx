// Saved views of the log explorer: a named query with its list columns and (optionally) a
// relative time range, shared by the whole organization.
import type { LogSavedView } from '@shared/logs';
import { Bookmark, BookmarkPlus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { relativeRangeLabel } from '../../components/timerange';
import { Checkbox, Field, Input } from '../../components/form';
import { Modal, Popover } from '../../components/overlay';
import { Button, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { logsApi, useSavedViews } from './api';

export function SavedViewsMenu({
  query,
  columns,
  preset,
  onApply,
}: {
  query: string;
  columns: string[];
  /** Current relative range ("15m"), or null for an absolute range. */
  preset: string | null;
  onApply: (view: LogSavedView) => void;
}) {
  const views = useSavedViews();
  const canEdit = useCan('responder');
  const [saving, setSaving] = useState(false);
  const remove = useAction((id: string) => logsApi.deleteView(id), { invalidate: [['logs', 'views']], success: 'View deleted' });

  return (
    <>
      <Popover
        align="right"
        width="w-80"
        className="p-0"
        trigger={({ toggle }) => (
          <Button size="sm" variant="secondary" icon={<Bookmark />} onClick={toggle}>
            Views
          </Button>
        )}
      >
        {(close) => (
          <div>
            <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2">
              <span className="text-xs font-semibold text-zinc-200">Saved views</span>
              {canEdit && (
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<BookmarkPlus />}
                  onClick={() => {
                    close();
                    setSaving(true);
                  }}
                >
                  Save current
                </Button>
              )}
            </div>
            <div className="max-h-80 overflow-y-auto p-1">
              {views.isLoading ? (
                <div className="flex justify-center py-6">
                  <Spinner />
                </div>
              ) : !views.data?.length ? (
                <p className="px-3 py-5 text-center text-xs leading-relaxed text-zinc-500">
                  No saved views yet. Save a query with its columns and time range to come back to it in one click.
                </p>
              ) : (
                views.data.map((v) => (
                  <div key={v.id} className="group flex items-start gap-1 rounded-md hover:bg-zinc-800/70">
                    <button
                      type="button"
                      onClick={() => {
                        onApply(v);
                        close();
                      }}
                      className="min-w-0 flex-1 cursor-pointer px-2.5 py-1.5 text-left"
                    >
                      <span className="block truncate text-[13px] text-zinc-100">{v.name}</span>
                      <span className="block truncate font-mono text-[11px] text-zinc-500">
                        {v.query || '*'}
                        {v.timeRange ? ` · ${v.timeRange}` : ''}
                        {v.columns.length ? ` · ${v.columns.length} column${v.columns.length === 1 ? '' : 's'}` : ''}
                      </span>
                    </button>
                    {canEdit && (
                      <button
                        type="button"
                        aria-label={`Delete view ${v.name}`}
                        onClick={async () => {
                          close();
                          if (await confirmDialog({ title: `Delete view “${v.name}”?`, message: 'The view is removed for everyone in the organization.', confirmLabel: 'Delete', danger: true }))
                            remove.mutate(v.id);
                        }}
                        className="mt-1.5 mr-1 hidden cursor-pointer rounded p-1 text-zinc-500 group-hover:block hover:bg-zinc-700 hover:text-rose-300"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </Popover>
      <SaveViewModal open={saving} onClose={() => setSaving(false)} query={query} columns={columns} preset={preset} />
    </>
  );
}

function SaveViewModal({ open, onClose, query, columns, preset }: { open: boolean; onClose: () => void; query: string; columns: string[]; preset: string | null }) {
  const [name, setName] = useState('');
  const [keepRange, setKeepRange] = useState(true);
  const save = useAction(() => logsApi.createView({ name: name.trim(), query, columns, timeRange: keepRange && preset ? preset : null }), {
    invalidate: [['logs', 'views']],
    success: 'View saved',
    onSuccess: () => {
      setName('');
      onClose();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) save.mutate();
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Save view"
      description="Saved views are shared with everyone in your organization."
      icon={<BookmarkPlus />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="save-log-view" loading={save.isPending} disabled={!name.trim()}>
            Save view
          </Button>
        </>
      }
    >
      <form id="save-log-view" onSubmit={submit} className="space-y-4">
        <Field label="Name" required>
          <Input autoFocus value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="Checkout errors" />
        </Field>
        <Field label="Query">
          <div className="rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs break-all text-zinc-300">{query || '* (all logs)'}</div>
        </Field>
        {columns.length > 0 && <p className="text-xs text-zinc-500">Columns: {columns.join(', ')}</p>}
        {preset && <Checkbox checked={keepRange} onChange={setKeepRange} label={`Also save the time range (${relativeRangeLabel(preset).toLowerCase()})`} />}
      </form>
    </Modal>
  );
}
