import { clsx } from 'clsx';
import { Database, FileSpreadsheet, Plus, Trash2, Upload } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { RPA_COLUMN_TYPES, type RpaColumnType, type RpaDatasetColumn } from '@shared/rpa';
import { EmptyState, PageHeader, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SegmentedControl, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatBytes, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { rpaApi, useRpaDatasets, type CsvPreview } from './api';
import { readText, RpaNav } from './parts';

export const COLUMN_TYPE_LABEL: Record<RpaColumnType, string> = { string: 'Text', number: 'Number', boolean: 'Yes / no', date: 'Date' };
const COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_ ]{0,59}$/;
const MAX_CSV_BYTES = 12 * 1024 * 1024;

export default function Datasets() {
  useDocumentTitle('RPA datasets');
  const datasets = useRpaDatasets();
  const canEdit = useCan('responder');
  const [open, setOpen] = useState(false);
  return (
    <div>
      <PageHeader
        icon={<Database />}
        title="Datasets"
        description="Tables your bots read, loop over and update: customers, invoices, SKUs. Import a CSV or start from columns."
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setOpen(true)}>
              New dataset
            </Button>
          )
        }
      />
      <RpaNav />
      <QueryState query={datasets}>
        {(list) =>
          list.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Database />}
                title="No datasets yet"
                description="A dataset is a small table stored in Opsvorn. Bots read rows with the Dataset steps, and you can run a bot once per row."
                action={
                  canEdit && (
                    <Button variant="primary" icon={<Upload />} onClick={() => setOpen(true)}>
                      Import a CSV
                    </Button>
                  )
                }
              />
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <Table>
                <THead>
                  <TH>Name</TH>
                  <TH>Columns</TH>
                  <TH className="text-right">Rows</TH>
                  <TH>Used by</TH>
                  <TH className="text-right">Updated</TH>
                </THead>
                <tbody>
                  {list.map((d) => (
                    <TR key={d.id}>
                      <TD className="max-w-[22rem]">
                        <Link to={`/rpa/datasets/${d.id}`} className="font-medium text-zinc-100 hover:text-accent-200">
                          {d.name}
                        </Link>
                        {d.description && <p className="truncate text-xs text-zinc-500">{d.description}</p>}
                      </TD>
                      <TD className="max-w-[22rem]">
                        <div className="flex flex-wrap gap-1">
                          {d.columns.slice(0, 5).map((c) => (
                            <span key={c.name} className={clsx('rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[11px]', c.name === d.uniqueKey ? 'text-accent-200' : 'text-zinc-400')}>
                              {c.name}
                            </span>
                          ))}
                          {d.columns.length > 5 && <span className="text-[11px] text-zinc-500">+{d.columns.length - 5}</span>}
                        </div>
                      </TD>
                      <TD className="tabular text-right text-zinc-200">{d.rowCount.toLocaleString()}</TD>
                      <TD>
                        {d.usedBy.length ? (
                          <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs">
                            {d.usedBy.slice(0, 3).map((b) => (
                              <Link key={b.id} to={`/rpa/bots/${b.id}`} className="text-zinc-300 hover:text-accent-200">
                                {b.name}
                              </Link>
                            ))}
                            {d.usedBy.length > 3 && <span className="text-zinc-500">+{d.usedBy.length - 3}</span>}
                          </div>
                        ) : (
                          <span className="text-xs text-zinc-600">No bots</span>
                        )}
                      </TD>
                      <TD className="text-right text-xs text-zinc-500">{relativeTime(d.updatedAt)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </Card>
          )
        }
      </QueryState>
      {open && <NewDatasetModal onClose={() => setOpen(false)} />}
    </div>
  );
}

/** A drop zone that reads one CSV file as text. */
export function CsvDrop({ onText, children, className }: { onText: (text: string, file: File) => void; children?: ReactNode; className?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const take = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_CSV_BYTES) {
      toast.error('That file is too big', { description: `CSV imports are limited to ${formatBytes(MAX_CSV_BYTES)}.` });
      return;
    }
    onText(await readText(file), file);
  };
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void take(e.dataTransfer.files[0]);
      }}
      className={clsx(
        'flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center transition-colors',
        dragging ? 'border-accent-400 bg-accent-500/[0.06]' : 'border-zinc-700 bg-zinc-900/40',
        className,
      )}
    >
      <FileSpreadsheet className="size-6 text-zinc-500" />
      {children ?? <p className="text-sm text-zinc-300">Drop a CSV file here</p>}
      <Button size="sm" variant="secondary" icon={<Upload className="size-3.5" />} onClick={() => input.current?.click()}>
        Choose a file
      </Button>
      <input
        ref={input}
        type="file"
        accept=".csv,.tsv,.txt,text/csv,text/plain"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          void take(file);
        }}
      />
    </div>
  );
}

/** First rows of a parsed CSV, as a compact table. */
export function PreviewTable({ columns, rows, total }: { columns: string[]; rows: Array<Record<string, unknown>>; total: number }) {
  return (
    <div>
      <div className="max-h-56 overflow-auto rounded-lg border border-zinc-800">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-zinc-900">
            <tr>
              {columns.map((c) => (
                <th key={c} className="border-b border-zinc-800 px-2.5 py-1.5 text-left font-medium whitespace-nowrap text-zinc-400">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-b border-zinc-800/60 last:border-0">
                {columns.map((c) => (
                  <td key={c} className="max-w-[14rem] truncate px-2.5 py-1 text-zinc-300">
                    {String(r[c] ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1.5 text-xs text-zinc-500">
        {total > rows.length ? `First ${rows.length} of ${total.toLocaleString()} rows.` : `${total.toLocaleString()} ${total === 1 ? 'row' : 'rows'}.`}
      </p>
    </div>
  );
}

export interface ColumnDraft extends RpaDatasetColumn {
  /** The column's name when the editor opened, so a rename keeps its values. */
  from?: string;
  key: number;
}

/** Editable column list: name, type, required, and the unique key. */
export function ColumnsEditor({
  columns,
  onChange,
  uniqueKey,
  onUniqueKey,
  lockNames,
}: {
  columns: ColumnDraft[];
  onChange: (next: ColumnDraft[]) => void;
  uniqueKey: string | null;
  onUniqueKey: (key: string | null) => void;
  /** Names come from a CSV header: only types, required and the key can change. */
  lockNames?: boolean;
}) {
  const patch = (key: number, p: Partial<ColumnDraft>) => {
    const prev = columns.find((c) => c.key === key);
    onChange(columns.map((c) => (c.key === key ? { ...c, ...p } : c)));
    if (prev && p.name !== undefined && prev.name === uniqueKey) onUniqueKey(p.name);
  };
  const names = columns.map((c) => c.name.trim());
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-[minmax(0,1fr)_8.5rem_5.5rem_5.5rem_2rem] items-center gap-2 px-0.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
        <span>Column</span>
        <span>Type</span>
        <span className="text-center">Required</span>
        <span className="text-center">Unique key</span>
        <span />
      </div>
      {columns.map((c, i) => {
        const name = c.name.trim();
        const bad = name !== '' && (!COLUMN_NAME.test(name) || names.indexOf(name) !== i);
        return (
          <div key={c.key} className="grid grid-cols-[minmax(0,1fr)_8.5rem_5.5rem_5.5rem_2rem] items-center gap-2">
            <Input
              inputSize="sm"
              value={c.name}
              readOnly={lockNames}
              placeholder="column_name"
              aria-invalid={bad}
              className={clsx('font-mono', bad && 'border-rose-500/60')}
              title={bad ? 'Start with a letter; use letters, digits, spaces and _. Names must be unique.' : undefined}
              onChange={(e) => patch(c.key, { name: e.target.value })}
            />
            <Select
              inputSize="sm"
              value={c.type}
              onChange={(e) => patch(c.key, { type: e.target.value as RpaColumnType })}
              options={RPA_COLUMN_TYPES.map((t) => ({ value: t, label: COLUMN_TYPE_LABEL[t] }))}
            />
            <label className="flex cursor-pointer justify-center">
              <input type="checkbox" className="size-3.5 accent-[var(--color-accent-500)]" checked={!!c.required} onChange={(e) => patch(c.key, { required: e.target.checked })} />
            </label>
            <label className="flex cursor-pointer justify-center">
              <input
                type="radio"
                name="unique-key"
                className="size-3.5 accent-[var(--color-accent-500)]"
                checked={!!name && uniqueKey === c.name}
                onChange={() => onUniqueKey(c.name)}
                onClick={() => uniqueKey === c.name && onUniqueKey(null)}
              />
            </label>
            <IconButton
              label="Remove column"
              size="sm"
              disabled={columns.length === 1 || lockNames}
              onClick={() => {
                onChange(columns.filter((x) => x.key !== c.key));
                if (uniqueKey === c.name) onUniqueKey(null);
              }}
            >
              <Trash2 />
            </IconButton>
          </div>
        );
      })}
      <div className="flex items-center justify-between">
        {lockNames ? (
          <span className="text-xs text-zinc-500">Names come from the CSV header. Rename columns after the import.</span>
        ) : (
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus className="size-3.5" />}
          onClick={() => onChange([...columns, { name: '', type: 'string', key: Math.max(0, ...columns.map((c) => c.key)) + 1 }])}
        >
          Add column
        </Button>
        )}
        <span className="text-xs text-zinc-500">{uniqueKey ? `Rows are matched by ${uniqueKey} when you upsert.` : 'Pick a unique key to update rows in place on import.'}</span>
      </div>
    </div>
  );
}

export function columnsError(columns: ColumnDraft[]): string | null {
  if (!columns.length) return 'Add at least one column.';
  const seen = new Set<string>();
  for (const c of columns) {
    const n = c.name.trim();
    if (!n) return 'Every column needs a name.';
    if (!COLUMN_NAME.test(n)) return `"${n}" must start with a letter and use only letters, digits, spaces and _.`;
    if (seen.has(n)) return `"${n}" appears twice.`;
    seen.add(n);
  }
  return null;
}

export const toDrafts = (cols: RpaDatasetColumn[]): ColumnDraft[] => cols.map((c, i) => ({ ...c, from: c.name, key: i + 1 }));

function NewDatasetModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const [mode, setMode] = useState<'csv' | 'empty'>('csv');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [csv, setCsv] = useState<{ text: string; file: string } | null>(null);
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [columns, setColumns] = useState<ColumnDraft[]>([{ name: 'id', type: 'string', required: true, key: 1 }]);
  const [uniqueKey, setUniqueKey] = useState<string | null>('id');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (text: string, file: File) => {
    setError(null);
    try {
      const p = await rpaApi.previewCsv(text);
      setCsv({ text, file: file.name });
      setPreview(p);
      setColumns(p.columns.map((c, i) => ({ ...c, key: i + 1 })));
      setUniqueKey(p.columns.find((c) => /^(id|key|sku|code|number|email)$/i.test(c.name))?.name ?? null);
      if (!name) setName(file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 120));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const colError = columnsError(columns);
  const ready = name.trim() && !colError && (mode === 'empty' || csv);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const cols = columns.map(({ name: n, type, required }) => ({ name: n.trim(), type, ...(required ? { required } : {}) }));
      const ds = await rpaApi.createDataset({
        name: name.trim(),
        description: description.trim() || undefined,
        columns: cols,
        uniqueKey,
        csv: mode === 'csv' ? csv?.text : undefined,
      });
      toast.success(`Created ${ds.name}`, { description: mode === 'csv' ? `${ds.import.inserted.toLocaleString()} rows imported.` : undefined });
      navigate(`/rpa/datasets/${ds.id}`);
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
      title="New dataset"
      icon={<Database />}
      size="xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!ready} onClick={() => void create()}>
            {mode === 'csv' && preview ? `Create with ${preview.total.toLocaleString()} rows` : 'Create dataset'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <SegmentedControl
          value={mode}
          onChange={(v) => setMode(v)}
          options={[
            { value: 'csv', label: 'Import a CSV' },
            { value: 'empty', label: 'Start from columns' },
          ]}
        />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Open invoices" maxLength={120} autoFocus={mode === 'empty'} />
          </Field>
          <Field label="Description" hint="Optional">
            <Textarea rows={1} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Where the rows come from and who keeps them up to date" />
          </Field>
        </div>
        {mode === 'csv' && !preview && (
          <CsvDrop onText={(t, f) => void load(t, f)}>
            <p className="text-sm text-zinc-300">Drop a CSV file here</p>
            <p className="text-xs text-zinc-500">The first line is the header. Commas, semicolons and tabs are detected. Column types are guessed from the values.</p>
          </CsvDrop>
        )}
        {mode === 'csv' && preview && csv && (
          <>
            <div className="flex items-center gap-2 text-sm">
              <FileSpreadsheet className="size-4 text-zinc-500" />
              <span className="text-zinc-200">{csv.file}</span>
              <Badge tone="neutral">{preview.delimiter === '\t' ? 'Tab separated' : `Separated by ${preview.delimiter}`}</Badge>
              <Button size="xs" variant="ghost" className="ml-auto" onClick={() => (setPreview(null), setCsv(null))}>
                Choose another file
              </Button>
            </div>
            <PreviewTable columns={preview.columns.map((c) => c.name)} rows={preview.rows.slice(0, 8)} total={preview.total} />
          </>
        )}
        {(mode === 'empty' || preview) && (
          <div>
            <div className="mb-2 text-[13px] font-medium text-zinc-200">Columns</div>
            <ColumnsEditor columns={columns} onChange={setColumns} uniqueKey={uniqueKey} onUniqueKey={setUniqueKey} lockNames={mode === 'csv'} />
          </div>
        )}
        {colError && (mode === 'empty' || preview) && columns.some((c) => c.name.trim()) && <p className="text-xs text-amber-300">{colError}</p>}
        {error && <p className="rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs whitespace-pre-wrap text-rose-200">{error}</p>}
      </div>
    </Modal>
  );
}
