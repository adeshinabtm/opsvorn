import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ChevronLeft, ChevronRight, Columns3, Database, Download, EllipsisVertical, KeyRound, Plus, Trash2, Upload } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { coerceCell, type RpaDataset, type RpaDatasetColumn, type RpaDatasetRow } from '@shared/rpa';
import { EmptyState, PageHeader, QueryState } from '../../components/data';
import { Input, SearchInput, SegmentedControl, Select } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { relativeTime } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { pressable } from '../../lib/press';
import { toast } from '../../lib/toast';
import { datasetExportUrl, rpaApi, useRpaDataset, useRpaRows, type ImportResult } from './api';
import { ColumnsEditor, columnsError, COLUMN_TYPE_LABEL, CsvDrop, PreviewTable, toDrafts, type ColumnDraft } from './Datasets';
import { RpaNav } from './parts';

const PAGE = 100;

export default function DatasetDetail() {
  const { id } = useParams<{ id: string }>();
  const ds = useRpaDataset(id);
  return <QueryState query={ds}>{(d) => <DatasetPage key={d.id} ds={d} />}</QueryState>;
}

function download(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
}

const importSummary = (r: ImportResult) =>
  [r.inserted && `${r.inserted.toLocaleString()} added`, r.updated && `${r.updated.toLocaleString()} updated`, r.skipped && `${r.skipped.toLocaleString()} skipped`].filter(Boolean).join(', ') ||
  'Nothing changed';

function DatasetPage({ ds }: { ds: RpaDataset }) {
  useDocumentTitle(ds.name);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [search, setSearch] = useState('');
  const q = useDebounced(search.trim(), 300);
  const [page, setPage] = useState(0);
  const rows = useRpaRows(ds.id, { offset: page * PAGE, limit: PAGE, q: q || undefined });
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState<{ rowId: number; column: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [columnsOpen, setColumnsOpen] = useState(false);

  const refresh = () => qc.invalidateQueries({ queryKey: ['rpa', 'dataset', ds.id] }).then(() => qc.invalidateQueries({ queryKey: ['rpa', 'datasets'] }));

  const remove = async () => {
    const used = ds.usedBy.length > 0;
    const ok = await confirmDialog({
      title: `Delete ${ds.name}?`,
      message: used
        ? `${ds.usedBy.map((b) => b.name).join(', ')} ${ds.usedBy.length === 1 ? 'uses' : 'use'} this dataset; their Dataset steps will fail. All ${ds.rowCount.toLocaleString()} rows are deleted.`
        : `All ${ds.rowCount.toLocaleString()} rows are deleted.`,
      confirmLabel: 'Delete dataset',
      danger: true,
      typeToConfirm: used ? ds.name : undefined,
    });
    if (!ok) return;
    try {
      await rpaApi.deleteDataset(ds.id, used);
      void qc.invalidateQueries({ queryKey: ['rpa', 'datasets'] });
      toast.success(`Deleted ${ds.name}`);
      navigate('/rpa/datasets');
    } catch (err) {
      toast.error('Could not delete the dataset', { description: errorMessage(err) });
    }
  };

  const deleteSelected = async () => {
    const ids = [...selected];
    if (!(await confirmDialog({ title: `Delete ${ids.length} ${ids.length === 1 ? 'row' : 'rows'}?`, message: 'This cannot be undone.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      const res = await rpaApi.deleteRows(ds.id, ids);
      setSelected(new Set());
      await refresh();
      toast.success(`Deleted ${res.deleted} ${res.deleted === 1 ? 'row' : 'rows'}`);
    } catch (err) {
      toast.error('Could not delete the rows', { description: errorMessage(err) });
    }
  };

  const total = rows.data?.total ?? 0;
  const list = rows.data?.rows ?? [];
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const allOnPage = list.length > 0 && list.every((r) => selected.has(r.id));

  return (
    <div>
      <PageHeader
        back={{ to: '/rpa/datasets', label: 'Datasets' }}
        icon={<Database />}
        title={ds.name}
        description={ds.description || undefined}
        meta={
          <>
            <Badge tone="neutral">{ds.rowCount.toLocaleString()} rows</Badge>
            {ds.uniqueKey && (
              <Badge tone="accent" icon={<KeyRound />} title="Upserts match rows on this column">
                {ds.uniqueKey}
              </Badge>
            )}
            {ds.usedBy.length > 0 && (
              <span className="text-xs text-zinc-500">
                Used by{' '}
                {ds.usedBy.map((b, i) => (
                  <span key={b.id}>
                    {i > 0 && ', '}
                    <Link to={`/rpa/bots/${b.id}`} className="text-zinc-300 hover:text-accent-200">
                      {b.name}
                    </Link>
                  </span>
                ))}
              </span>
            )}
            <span className="text-xs text-zinc-500">Updated {relativeTime(ds.updatedAt)}</span>
          </>
        }
        actions={
          <>
            <Button icon={<Download />} onClick={() => download(datasetExportUrl(ds.id))}>
              Export CSV
            </Button>
            {canEdit && (
              <Button icon={<Upload />} onClick={() => setImportOpen(true)}>
                Import CSV
              </Button>
            )}
            {canEdit && (
              <Menu
                items={[
                  { label: 'Edit columns…', icon: <Columns3 />, onClick: () => setColumnsOpen(true) },
                  'divider',
                  { label: 'Delete dataset', icon: <Trash2 />, danger: true, onClick: () => void remove() },
                ]}
                trigger={({ toggle }) => (
                  <IconButton label="More actions" variant="secondary" onClick={toggle}>
                    <EllipsisVertical />
                  </IconButton>
                )}
              />
            )}
          </>
        }
      />
      <RpaNav />

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-3 py-2.5">
          <SearchInput
            value={search}
            onChange={(v) => {
              setSearch(v);
              setPage(0);
            }}
            placeholder="Search every column…"
            className="sm:w-72"
          />
          {selected.size > 0 && canEdit && (
            <Button size="sm" variant="danger" icon={<Trash2 className="size-3.5" />} onClick={() => void deleteSelected()}>
              Delete {selected.size} {selected.size === 1 ? 'row' : 'rows'}
            </Button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {canEdit && !adding && (
              <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" />} onClick={() => setAdding(true)}>
                Add row
              </Button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead className="border-b border-zinc-800/80 text-[11px] font-medium tracking-wide text-zinc-500">
              <tr>
                {canEdit && (
                  <th className="w-9 py-2 pl-4">
                    <input
                      type="checkbox"
                      aria-label="Select every row on this page"
                      className="size-3.5 accent-[var(--color-accent-500)]"
                      checked={allOnPage}
                      onChange={(e) => setSelected(e.target.checked ? new Set([...selected, ...list.map((r) => r.id)]) : new Set([...selected].filter((id) => !list.some((r) => r.id === id))))}
                    />
                  </th>
                )}
                {ds.columns.map((c) => (
                  <th key={c.name} className={clsx('px-3 py-2 font-medium whitespace-nowrap first:pl-4', c.type === 'number' && 'text-right')} title={`${COLUMN_TYPE_LABEL[c.type]}${c.required ? ', required' : ''}`}>
                    <span className={clsx('font-mono normal-case', c.name === ds.uniqueKey ? 'text-accent-200' : 'text-zinc-300')}>{c.name}</span>
                    <span className="ml-1.5 text-[10px] text-zinc-600 uppercase">{COLUMN_TYPE_LABEL[c.type]}</span>
                  </th>
                ))}
                <th className="px-3 py-2 pr-4 text-right font-medium whitespace-nowrap uppercase">Updated</th>
              </tr>
            </thead>
            <tbody>
              {adding && <NewRow ds={ds} onDone={() => setAdding(false)} onSaved={refresh} />}
              {list.map((r) => (
                <tr key={r.id} className={clsx('group border-b border-zinc-800/60 last:border-0', selected.has(r.id) ? 'bg-accent-500/[0.06]' : 'hover:bg-zinc-900/60')}>
                  {canEdit && (
                    <td className="py-1 pl-4">
                      <input
                        type="checkbox"
                        aria-label="Select row"
                        className="size-3.5 accent-[var(--color-accent-500)]"
                        checked={selected.has(r.id)}
                        onChange={(e) => {
                          const next = new Set(selected);
                          if (e.target.checked) next.add(r.id);
                          else next.delete(r.id);
                          setSelected(next);
                        }}
                      />
                    </td>
                  )}
                  {ds.columns.map((c) =>
                    editing?.rowId === r.id && editing.column === c.name ? (
                      <td key={c.name} className="px-1.5 py-0.5 first:pl-4">
                        <CellEditor ds={ds} row={r} column={c} onDone={() => setEditing(null)} />
                      </td>
                    ) : (
                      <td
                        key={c.name}
                        className={clsx('max-w-[18rem] truncate px-3 py-1.5 first:pl-4', c.type === 'number' && 'text-right', canEdit && 'cursor-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-400')}
                        {...(canEdit && { ...pressable(() => setEditing({ rowId: r.id, column: c.name })), role: undefined })}
                        title={canEdit ? 'Click to edit' : undefined}
                      >
                        <Cell value={r.data[c.name]} type={c.type} />
                      </td>
                    ),
                  )}
                  <td className="px-3 py-1.5 pr-4 text-right text-xs whitespace-nowrap text-zinc-500">{relativeTime(r.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {rows.isSuccess && list.length === 0 && !adding && (
          <EmptyState
            compact
            icon={<Database />}
            title={q ? 'No rows match' : 'No rows yet'}
            description={q ? 'Try another search.' : 'Import a CSV, add rows by hand, or let a bot write them with the Dataset steps.'}
          />
        )}
        {rows.isError && <p className="px-4 py-6 text-sm text-rose-300">{errorMessage(rows.error)}</p>}

        {total > 0 && (
          <div className="flex items-center justify-between border-t border-zinc-800/80 px-4 py-2 text-xs text-zinc-500">
            <span className="tabular">
              {(page * PAGE + 1).toLocaleString()}–{Math.min(total, (page + 1) * PAGE).toLocaleString()} of {total.toLocaleString()}
              {q && ' matching'}
            </span>
            {pages > 1 && (
              <div className="flex items-center gap-1">
                <IconButton label="Previous page" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
                  <ChevronLeft />
                </IconButton>
                <span className="tabular px-1">
                  Page {page + 1} of {pages}
                </span>
                <IconButton label="Next page" size="sm" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>
                  <ChevronRight />
                </IconButton>
              </div>
            )}
          </div>
        )}
      </Card>

      {importOpen && <ImportModal ds={ds} onClose={() => setImportOpen(false)} onImported={refresh} />}
      {columnsOpen && <ColumnsModal ds={ds} onClose={() => setColumnsOpen(false)} onSaved={refresh} />}
    </div>
  );
}

function Cell({ value, type }: { value: unknown; type: RpaDatasetColumn['type'] }) {
  if (value === null || value === undefined || value === '') return <span className="text-zinc-700">—</span>;
  if (type === 'boolean') return <span className={value ? 'text-emerald-300' : 'text-zinc-400'}>{value ? 'Yes' : 'No'}</span>;
  if (type === 'number' && typeof value === 'number') return <span className="tabular text-zinc-100">{value.toLocaleString(undefined, { maximumFractionDigits: 6 })}</span>;
  if (type === 'date') return <span className="tabular text-zinc-200">{String(value).replace('T', ' ').replace(/(:\d\d)\.\d+Z$/, '$1Z')}</span>;
  return <span className="text-zinc-200">{String(value)}</span>;
}

const asText = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v));

function CellInput({ column, value, onChange, onKeyDown, autoFocus }: { column: RpaDatasetColumn; value: string; onChange: (v: string) => void; onKeyDown?: (e: KeyboardEvent) => void; autoFocus?: boolean }) {
  if (column.type === 'boolean')
    return (
      <Select inputSize="sm" value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} autoFocus={autoFocus} className="min-w-20">
        <option value="">—</option>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </Select>
    );
  return (
    <Input
      inputSize="sm"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      autoFocus={autoFocus}
      inputMode={column.type === 'number' ? 'decimal' : undefined}
      placeholder={column.type === 'date' ? 'YYYY-MM-DD' : column.required ? 'Required' : ''}
      className={clsx('min-w-28', column.type === 'number' && 'tabular text-right')}
    />
  );
}

function CellEditor({ ds, row, column, onDone }: { ds: RpaDataset; row: RpaDatasetRow; column: RpaDatasetColumn; onDone: () => void }) {
  const qc = useQueryClient();
  const [value, setValue] = useState(asText(row.data[column.name]));
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (value === asText(row.data[column.name])) return onDone();
    let typed: unknown;
    try {
      typed = coerceCell(column, value);
    } catch (err) {
      toast.error((err as Error).message);
      return;
    }
    setSaving(true);
    try {
      const updated = await rpaApi.updateRow(ds.id, row.id, { [column.name]: typed });
      qc.setQueriesData<{ total: number; rows: RpaDatasetRow[] }>({ queryKey: ['rpa', 'dataset', ds.id, 'rows'] }, (old) =>
        old ? { ...old, rows: old.rows.map((r) => (r.id === updated.id ? updated : r)) } : old,
      );
      onDone();
    } catch (err) {
      toast.error('Could not save the value', { description: errorMessage(err) });
      setSaving(false);
    }
  };
  return (
    <div className={clsx(saving && 'opacity-60')} onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && !saving && void save()}>
      <CellInput
        column={column}
        value={value}
        onChange={setValue}
        autoFocus
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void save();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onDone();
          }
        }}
      />
    </div>
  );
}

function NewRow({ ds, onDone, onSaved }: { ds: RpaDataset; onDone: () => void; onSaved: () => Promise<unknown> }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const save = async () => {
    const data: Record<string, unknown> = {};
    try {
      for (const c of ds.columns) data[c.name] = coerceCell(c, values[c.name] ?? '');
    } catch (err) {
      toast.error((err as Error).message);
      return;
    }
    setSaving(true);
    try {
      await rpaApi.addRows(ds.id, [data], 'append');
      await onSaved();
      setValues({});
      toast.success('Row added');
      onDone();
    } catch (err) {
      toast.error('Could not add the row', { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void save();
    } else if (e.key === 'Escape') onDone();
  };
  return (
    <tr className="border-b border-accent-500/20 bg-accent-500/[0.04]">
      <td className="py-1 pl-4" />
      {ds.columns.map((c, i) => (
        <td key={c.name} className="px-1.5 py-1 first:pl-4">
          <CellInput column={c} value={values[c.name] ?? ''} onChange={(v) => setValues({ ...values, [c.name]: v })} onKeyDown={keys} autoFocus={i === 0} />
        </td>
      ))}
      <td className="px-3 py-1 pr-4 text-right whitespace-nowrap">
        <div className="flex justify-end gap-1">
          <Button size="xs" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
          <Button size="xs" variant="primary" loading={saving} onClick={() => void save()}>
            Add
          </Button>
        </div>
      </td>
    </tr>
  );
}

type ImportMode = 'append' | 'upsert' | 'replace';

function ImportModal({ ds, onClose, onImported }: { ds: RpaDataset; onClose: () => void; onImported: () => Promise<unknown> }) {
  const [csv, setCsv] = useState<{ text: string; file: string; header: string[]; rows: Array<Record<string, string>>; total: number } | null>(null);
  const [mode, setMode] = useState<ImportMode>(ds.uniqueKey ? 'upsert' : 'append');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = async (text: string, file: File) => {
    setError(null);
    try {
      const p = await rpaApi.previewCsv(text);
      setCsv({ text, file: file.name, header: p.columns.map((c) => c.name), rows: p.rows.slice(0, 6), total: p.total });
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  const known = new Set(ds.columns.map((c) => c.name.toLowerCase()));
  const unknown = csv?.header.filter((h) => !known.has(h.toLowerCase())) ?? [];
  const run = async () => {
    if (!csv) return;
    if (
      mode === 'replace' &&
      !(await confirmDialog({
        title: `Replace all ${ds.rowCount.toLocaleString()} rows?`,
        message: `Every row in ${ds.name} is deleted and the ${csv.total.toLocaleString()} rows from ${csv.file} take their place.`,
        confirmLabel: 'Replace rows',
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setError(null);
    try {
      const res = await rpaApi.importCsv(ds.id, csv.text, mode);
      await onImported();
      toast.success(`Imported ${csv.file}`, { description: importSummary(res) });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={`Import rows into ${ds.name}`}
      icon={<Upload />}
      size="xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={mode === 'replace' ? 'danger' : 'primary'} loading={busy} disabled={!csv || unknown.length > 0} onClick={() => void run()}>
            {csv ? `${mode === 'replace' ? 'Replace with' : mode === 'upsert' ? 'Upsert' : 'Append'} ${csv.total.toLocaleString()} rows` : 'Import'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <SegmentedControl<ImportMode>
          value={mode}
          onChange={setMode}
          options={[
            { value: 'append', label: 'Append' },
            ...(ds.uniqueKey ? [{ value: 'upsert' as const, label: 'Upsert' }] : []),
            { value: 'replace', label: 'Replace all' },
          ]}
        />
        <p className="-mt-2 text-xs text-zinc-500">
          {mode === 'append'
            ? 'Adds every row from the file.'
            : mode === 'upsert'
              ? `Updates rows whose ${ds.uniqueKey} matches, adds the rest. Columns missing from the file keep their values.`
              : 'Deletes every row first, then adds the rows from the file.'}
        </p>
        {!csv ? (
          <CsvDrop onText={(t, f) => void load(t, f)}>
            <p className="text-sm text-zinc-300">Drop a CSV file here</p>
            <p className="text-xs text-zinc-500">
              The header must use this dataset's columns: <span className="font-mono text-zinc-400">{ds.columns.map((c) => c.name).join(', ')}</span>
            </p>
          </CsvDrop>
        ) : (
          <>
            <div className="flex items-center gap-2 text-sm">
              <span className="text-zinc-200">{csv.file}</span>
              <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setCsv(null)}>
                Choose another file
              </Button>
            </div>
            {unknown.length > 0 && (
              <p className="rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-200">
                {ds.name} has no column {unknown.map((u) => `"${u}"`).join(', ')}. Rename the header in the file or add the column first.
              </p>
            )}
            <PreviewTable columns={csv.header} rows={csv.rows} total={csv.total} />
          </>
        )}
        {error && <p className="rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs whitespace-pre-wrap text-rose-200">{error}</p>}
      </div>
    </Modal>
  );
}

function ColumnsModal({ ds, onClose, onSaved }: { ds: RpaDataset; onClose: () => void; onSaved: () => Promise<unknown> }) {
  const [columns, setColumns] = useState<ColumnDraft[]>(() => toDrafts(ds.columns));
  const [uniqueKey, setUniqueKey] = useState<string | null>(ds.uniqueKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = columnsError(columns);
  const kept = new Set(columns.map((c) => c.from).filter(Boolean));
  const dropped = ds.columns.filter((c) => !kept.has(c.name));
  const save = async () => {
    if (
      dropped.length &&
      ds.rowCount > 0 &&
      !(await confirmDialog({
        title: `Remove ${dropped.map((c) => c.name).join(', ')}?`,
        message: `The values in ${dropped.length === 1 ? 'this column' : 'these columns'} are deleted from all ${ds.rowCount.toLocaleString()} rows.`,
        confirmLabel: 'Remove and save',
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setError(null);
    try {
      const renames = Object.fromEntries(columns.filter((c) => c.from && c.from !== c.name.trim()).map((c) => [c.from!, c.name.trim()]));
      await rpaApi.updateDataset(ds.id, {
        columns: columns.map((c) => ({ name: c.name.trim(), type: c.type, ...(c.required ? { required: true } : {}) })),
        uniqueKey,
        renames,
      });
      await onSaved();
      toast.success('Columns saved');
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title="Edit columns"
      description="Renamed columns keep their values. Changing a type converts every row, and the save fails if a value does not fit."
      icon={<Columns3 />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!!problem} onClick={() => void save()}>
            Save columns
          </Button>
        </>
      }
    >
      <ColumnsEditor columns={columns} onChange={setColumns} uniqueKey={uniqueKey} onUniqueKey={setUniqueKey} />
      {problem && <p className="mt-3 text-xs text-amber-300">{problem}</p>}
      {error && <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs whitespace-pre-wrap text-rose-200">{error}</p>}
    </Modal>
  );
}
