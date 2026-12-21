// Reference tables (uploaded CSVs, e.g. customer tiers or service owners) and materialized views
// (a query's result, refreshed on a schedule) that queries can join like any other table.
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { CircleAlert, Database, FileUp, Layers, Play, Plus, RefreshCw, Table2, Trash2, Upload } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EmptyState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, SearchInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { http } from '../../lib/api';
import { hasRole, useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { explorerErrorText, KEY, MIN_REFRESH_MINUTES, useUserTables, type UserColType, type UserTable } from './api';
import { MAX_CSV_BYTES, previewCsv, tableNameFromFile } from './csv';
import { minutesText, paramsFor, rangeOptions, SqlField, useOwnerName, useRouteDraft, useSqlCheck } from './forms';
import { ExplorerHeader, useParam } from './shared';

type Kind = 'all' | 'reference' | 'views';
export interface ViewDraft {
  sql: string;
  params: Record<string, string>;
}

const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const NAME_HINT = 'Start with a letter; use lower-case letters, digits and underscores';

export const canEditTable = (user: { id: string; role: Parameters<typeof hasRole>[1] }, t: UserTable) => t.ownerId === user.id || hasRole(user, 'admin');
export const queryTableHref = (t: UserTable) => `/explorer?sql=${encodeURIComponent(`SELECT *\nFROM ${t.fullName}\nLIMIT 100`)}`;

export default function Tables() {
  useDocumentTitle('Tables & views');
  const user = useUser();
  const canWrite = useCan('responder');
  const tables = useUserTables();
  const ownerName = useOwnerName();
  const viewDraft = useRouteDraft<ViewDraft>('viewDraft');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [viewOpen, setViewOpen] = useState(Boolean(viewDraft));
  const [search, setSearch] = useParam('search');
  const [kindParam, setKind] = useParam('kind', 'all');
  const kind = (['all', 'reference', 'views'].includes(kindParam) ? kindParam : 'all') as Kind;

  const all = tables.data ?? [];
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return all
      .filter((t) => kind === 'all' || t.schema === kind)
      .filter((t) => !needle || `${t.fullName}\n${t.description}\n${t.columns.map((c) => c.name).join(' ')}`.toLowerCase().includes(needle))
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [all, kind, search]);

  const refresh = useAction((t: UserTable) => http.post<UserTable>(`/explorer/tables/${t.id}/refresh`), {
    invalidate: [[KEY]],
    onSuccess: (r) => (r.lastError ? toast.error(`Refresh failed: ${r.lastError}`) : toast.success(`Refreshed ${r.fullName}: ${pluralize(r.rowCount, 'row')}`)),
  });
  const remove = useAction((t: UserTable) => http.del(`/explorer/tables/${t.id}`), { invalidate: [[KEY]], success: (_, t) => `Deleted ${t.fullName}` });
  const askRemove = async (t: UserTable) => {
    if (await confirmDialog({ title: `Delete ${t.fullName}?`, message: 'Saved queries, reports and monitors that read it will fail until it is recreated.', confirmLabel: 'Delete', danger: true }))
      remove.mutate(t);
  };

  return (
    <div>
      <ExplorerHeader
        tab="tables"
        actions={
          canWrite && (
            <>
              <Button size="sm" icon={<Upload />} onClick={() => setUploadOpen(true)}>
                Upload CSV
              </Button>
              <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setViewOpen(true)}>
                Create view
              </Button>
            </>
          )
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Search tables and columns…" className="w-full sm:w-80" />
        <SegmentedControl<Kind>
          size="sm"
          value={kind}
          onChange={(v) => setKind(v)}
          options={[
            { value: 'all', label: 'All', count: all.length },
            { value: 'reference', label: 'Reference tables', count: all.filter((t) => t.schema === 'reference').length },
            { value: 'views', label: 'Views', count: all.filter((t) => t.schema === 'views').length },
          ]}
        />
      </div>
      <Card>
        {tables.isLoading ? (
          <div className="p-10 text-center text-sm text-zinc-500">Loading…</div>
        ) : !rows.length ? (
          <EmptyState
            icon={<Database />}
            title={all.length ? 'No tables match' : 'No reference tables or views yet'}
            description={
              all.length ? (
                'Try another search or filter.'
              ) : (
                <>
                  Upload a CSV (customer tiers, service owners, cost centres…) to join it with telemetry as <code className="text-zinc-300">reference.&lt;name&gt;</code>, or
                  save a query as a view that refreshes on a schedule as <code className="text-zinc-300">views.&lt;name&gt;</code>.
                </>
              )
            }
            action={
              canWrite &&
              !all.length && (
                <>
                  <Button icon={<Upload />} onClick={() => setUploadOpen(true)}>
                    Upload CSV
                  </Button>
                  <Button variant="primary" icon={<Plus />} onClick={() => setViewOpen(true)}>
                    Create view
                  </Button>
                </>
              )
            }
          />
        ) : (
          <Table>
            <THead>
              <TH>Name</TH>
              <TH>Kind</TH>
              <TH>Columns</TH>
              <TH className="text-right">Rows</TH>
              <TH>Freshness</TH>
              <TH>Owner</TH>
              <TH className="w-px" />
            </THead>
            <tbody>
              {rows.map((t) => {
                const editable = canEditTable(user, t);
                return (
                  <TR key={t.id}>
                    <TD className="max-w-[22rem]">
                      <Link to={`/explorer/tables/${t.id}`} className="font-mono text-[13px] font-medium text-zinc-100 hover:text-accent-200 hover:underline">
                        {t.fullName}
                      </Link>
                      {t.description && <p className="mt-0.5 truncate text-xs text-zinc-500">{t.description}</p>}
                    </TD>
                    <TD>
                      <KindBadge table={t} />
                    </TD>
                    <TD className="w-full max-w-0">
                      <p className="truncate font-mono text-[11.5px] text-zinc-400" title={t.columns.map((c) => `${c.name} ${c.type}`).join('\n')}>
                        {t.columns.length ? t.columns.map((c) => c.name).join(', ') : '—'}
                      </p>
                    </TD>
                    <TD className="tabular text-right text-zinc-300">{formatNumber(t.rowCount)}</TD>
                    <TD className="whitespace-nowrap">
                      <Freshness table={t} />
                    </TD>
                    <TD className="whitespace-nowrap text-zinc-300">{ownerName(t.ownerId)}</TD>
                    <TD>
                      <div className="flex items-center justify-end gap-0.5">
                        <ButtonLink to={queryTableHref(t)} size="xs" variant="ghost" icon={<Play />}>
                          Query
                        </ButtonLink>
                        {canWrite && t.schema === 'views' && (
                          <IconButton label="Refresh now" size="sm" disabled={refresh.isPending && refresh.variables?.id === t.id} onClick={() => refresh.mutate(t)}>
                            <RefreshCw className={clsx(refresh.isPending && refresh.variables?.id === t.id && 'animate-spin')} />
                          </IconButton>
                        )}
                        {canWrite && editable && (
                          <IconButton label="Delete" size="sm" className="hover:text-rose-300" onClick={() => void askRemove(t)}>
                            <Trash2 />
                          </IconButton>
                        )}
                      </div>
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      <UploadModal open={uploadOpen} onClose={() => setUploadOpen(false)} tables={all} />
      <ViewModal open={viewOpen} onClose={() => setViewOpen(false)} initial={viewDraft} />
    </div>
  );
}

export function KindBadge({ table }: { table: UserTable }) {
  return table.schema === 'views' ? (
    <Badge tone="violet" icon={<Layers />}>
      View
    </Badge>
  ) : (
    <Badge tone="emerald" icon={<Table2 />}>
      Reference
    </Badge>
  );
}

function Freshness({ table: t }: { table: UserTable }) {
  if (t.schema !== 'views')
    return (
      <span className="text-xs text-zinc-400">
        Uploaded <RelativeTime value={t.updatedAt} />
      </span>
    );
  return (
    <div className="text-xs">
      <div className="flex items-center gap-1.5 text-zinc-300">
        {t.lastError && (
          <span title={t.lastError} className="text-rose-400">
            <CircleAlert className="size-3.5" />
          </span>
        )}
        {t.refreshedAt ? (
          <span>
            Refreshed <RelativeTime value={t.refreshedAt} />
          </span>
        ) : (
          <span className="text-zinc-500">Not refreshed yet</span>
        )}
      </div>
      <div className="text-zinc-500">Every {minutesText(t.refreshMinutes ?? 60)}</div>
    </div>
  );
}

// ------------------------------------------------------------------ CSV upload

export function UploadModal({ open, onClose, tables, replacing }: { open: boolean; onClose: () => void; tables: UserTable[]; replacing?: UserTable | null }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const user = useUser();
  const fileInput = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState<'file' | 'paste'>('file');
  const [file, setFile] = useState<{ name: string; size: number; text: string } | null>(null);
  const [pasted, setPasted] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [types, setTypes] = useState<Record<string, UserColType>>({});
  const [replace, setReplace] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSource('file');
    setFile(null);
    setPasted('');
    setName(replacing?.name ?? '');
    setNameTouched(Boolean(replacing));
    setDescription(replacing?.description ?? '');
    setTypes({});
    setReplace(Boolean(replacing));
    setError(null);
  }, [open, replacing]);

  const text = source === 'file' ? (file?.text ?? '') : pasted;
  const deferred = useDeferredValue(text);
  const parsed = useMemo(() => {
    if (!deferred.trim()) return null;
    try {
      return { preview: previewCsv(deferred), error: null };
    } catch (err) {
      return { preview: null, error: (err as Error).message };
    }
  }, [deferred]);
  const preview = parsed?.preview ?? null;

  const readFile = async (f: File) => {
    setError(null);
    if (f.size > MAX_CSV_BYTES) return setError(`${f.name} is ${formatBytes(f.size)}; the limit is ${formatBytes(MAX_CSV_BYTES)}`);
    const t = await f.text();
    setFile({ name: f.name, size: f.size, text: t });
    setTypes({});
    if (!nameTouched) setName(tableNameFromFile(f.name));
  };

  const trimmed = name.trim();
  const nameError = trimmed && !NAME_RE.test(trimmed) ? NAME_HINT : null;
  const clash = tables.find((t) => t.schema === 'reference' && t.name === trimmed) ?? null;
  const mayReplace = clash ? canEditTable(user, clash) : false;
  const ready = Boolean(preview && trimmed && !nameError && (!clash || (replace && mayReplace)));

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const row = await http.post<UserTable>('/explorer/tables', { name: trimmed, description, csv: text, types, replace: Boolean(clash && replace) });
      toast.success(`${clash ? 'Replaced' : 'Created'} ${row.fullName}: ${pluralize(row.rowCount, 'row')}`);
      void qc.invalidateQueries({ queryKey: [KEY] });
      onClose();
      navigate(`/explorer/tables/${row.id}`);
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
      size="xl"
      icon={<FileUp />}
      title={replacing ? `Upload a new version of ${replacing.fullName}` : 'Upload a reference table'}
      description="A CSV with a header row (comma, semicolon, tab or pipe separated, up to 16 MB and 50,000 rows). Queries join it as reference.<name>."
      footer={
        <>
          {error && <p className="mr-auto max-w-[60%] text-xs break-words text-rose-300">{error}</p>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Upload />} loading={busy} disabled={!ready} onClick={() => void submit()}>
            {clash ? 'Replace table' : 'Upload'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Name" required error={nameError} hint={!nameError && trimmed ? `Queried as reference.${trimmed}` : undefined}>
            <Input
              value={name}
              mono
              placeholder="customers"
              disabled={Boolean(replacing)}
              onChange={(e) => {
                setName(e.target.value.toLowerCase());
                setNameTouched(true);
              }}
            />
          </Field>
          <Field label="Description">
            <Input value={description} placeholder="What the rows are and where they come from" onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </FormGrid>

        {clash && !replacing && (
          <div className="rounded-md border border-amber-500/25 bg-amber-500/5 px-3 py-2">
            {mayReplace ? (
              <Toggle
                checked={replace}
                onChange={setReplace}
                size="sm"
                label={`Replace reference.${clash.name}`}
                description={`Its ${pluralize(clash.rowCount, 'row')} and columns are swapped for this file; queries keep working if the columns they use are still there.`}
              />
            ) : (
              <p className="text-xs text-amber-200">reference.{clash.name} already exists and belongs to someone else; pick another name.</p>
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-2">
          <SegmentedControl
            size="sm"
            value={source}
            onChange={(v) => setSource(v)}
            options={[
              { value: 'file', label: 'File' },
              { value: 'paste', label: 'Paste' },
            ]}
          />
          {preview && (
            <span className="text-xs text-zinc-500">
              {pluralize(preview.rowCount, 'row')} · {pluralize(preview.header.length, 'column')} · {DELIMITERS[preview.delimiter] ?? preview.delimiter} separated
            </span>
          )}
        </div>

        {source === 'file' ? (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const f = e.dataTransfer.files[0];
              if (f) void readFile(f);
            }}
            className={clsx(
              'flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center transition-colors',
              dragging ? 'border-accent-500/70 bg-accent-500/5' : 'border-zinc-700 bg-zinc-950/40',
            )}
          >
            <FileUp className="size-5 text-zinc-500" />
            {file ? (
              <p className="text-sm text-zinc-200">
                {file.name} <span className="text-zinc-500">({formatBytes(file.size)})</span>
              </p>
            ) : (
              <p className="text-sm text-zinc-400">Drop a CSV file here</p>
            )}
            <Button size="sm" onClick={() => fileInput.current?.click()}>
              {file ? 'Choose another file' : 'Choose a file'}
            </Button>
            <input
              ref={fileInput}
              type="file"
              accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void readFile(f);
                e.target.value = '';
              }}
            />
          </div>
        ) : (
          <Textarea
            mono
            rows={7}
            value={pasted}
            onChange={(e) => {
              setPasted(e.target.value);
              setTypes({});
            }}
            placeholder={'customer,tier,region\nacme,enterprise,eu\nglobex,startup,us'}
          />
        )}

        {parsed?.error && (
          <p className="flex items-start gap-1.5 text-xs text-rose-300">
            <CircleAlert className="mt-px size-3.5 shrink-0" /> {parsed.error}
          </p>
        )}
        {preview && (
          <div className="overflow-x-auto rounded-lg border border-zinc-800">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/60 align-top">
                  {preview.names.map((n, i) => (
                    <th key={n} className="min-w-[8rem] px-2.5 py-2 font-normal">
                      <div className="font-mono text-[12px] font-medium text-zinc-100">{n}</div>
                      {preview.header[i] !== n && <div className="truncate text-[10.5px] text-zinc-500">“{preview.header[i]}”</div>}
                      <select
                        aria-label={`Type of ${n}`}
                        className="mt-1 h-6 w-full cursor-pointer rounded border border-zinc-700 bg-zinc-950 px-1 text-[11px] text-zinc-300"
                        value={types[n] ?? ''}
                        onChange={(e) =>
                          setTypes((t) => {
                            const next = { ...t };
                            if (e.target.value) next[n] = e.target.value as UserColType;
                            else delete next[n];
                            return next;
                          })
                        }
                      >
                        <option value="">Auto ({preview.inferred[i]})</option>
                        {(['text', 'number', 'bool', 'timestamp', 'json'] as const).map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r, i) => (
                  <tr key={i} className="border-b border-zinc-800/50 last:border-b-0">
                    {preview.names.map((n, j) => (
                      <td key={n} className="max-w-[16rem] truncate px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-300" title={r[j]}>
                        {r[j] === undefined || r[j] === '' ? <span className="text-zinc-600">NULL</span> : r[j]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {preview.rowCount > preview.rows.length && (
              <p className="border-t border-zinc-800 px-2.5 py-1.5 text-[11px] text-zinc-500">
                Showing {preview.rows.length} of {formatNumber(preview.rowCount)} rows. Values that do not fit their column type are stored as NULL.
              </p>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

const DELIMITERS: Record<string, string> = { ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'pipe' };

// ------------------------------------------------------------------ materialized views

const REFRESH_CHOICES = [5, 15, 30, 60, 180, 360, 720, 1440];

export function ViewModal({ open, onClose, initial, table }: { open: boolean; onClose: () => void; initial?: ViewDraft | null; table?: UserTable | null }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sql, setSql] = useState('');
  const [params, setParams] = useState<Record<string, string>>({});
  const [refreshMinutes, setRefreshMinutes] = useState(60);
  const [rangeMinutes, setRangeMinutes] = useState<number | null>(1440);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (table) {
      setName(table.name);
      setDescription(table.description);
      setSql(table.sql ?? '');
      setParams(table.params ?? {});
      setRefreshMinutes(table.refreshMinutes ?? 60);
      setRangeMinutes(table.rangeMinutes ?? null);
    } else {
      setName('');
      setDescription('');
      setSql(initial?.sql ?? '');
      setParams(initial?.params ?? {});
      setRefreshMinutes(60);
      setRangeMinutes(1440);
    }
  }, [open, table, initial]);

  const used = paramsFor(sql, params);
  const check = useSqlCheck(sql, used, open, rangeMinutes);
  const trimmed = name.trim();
  const nameError = trimmed && !NAME_RE.test(trimmed) ? NAME_HINT : null;
  const ready = Boolean(trimmed && !nameError && sql.trim() && check.result?.ok !== false);

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      let row: UserTable;
      if (table) {
        const queryChanged = sql !== table.sql || JSON.stringify(used) !== JSON.stringify(table.params ?? {});
        row = await http.patch<UserTable>(`/explorer/tables/${table.id}`, {
          name: trimmed,
          description,
          rangeMinutes,
          refreshMinutes,
          ...(queryChanged ? { sql, params: used } : {}),
        });
      } else {
        row = await http.post<UserTable>('/explorer/views', { name: trimmed, description, sql, params: used, rangeMinutes, refreshMinutes });
      }
      if (row.lastError) toast.error(`Saved, but the refresh failed: ${row.lastError}`);
      else toast.success(table ? `Updated ${row.fullName}` : `Created ${row.fullName}: ${pluralize(row.rowCount, 'row')}`);
      void qc.invalidateQueries({ queryKey: [KEY] });
      onClose();
      if (!table) navigate(`/explorer/tables/${row.id}`);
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
      size="xl"
      icon={<Layers />}
      title={table ? `Edit ${table.fullName}` : 'Create a view'}
      description="A view stores the result of a query and refreshes it on a schedule, so heavy queries run once and dashboards, reports and other queries read views.<name> cheaply. It runs with viewer access."
      footer={
        <>
          {error && <p className="mr-auto max-w-[60%] text-xs break-words text-rose-300">{error}</p>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={table ? undefined : <Plus />} loading={busy} disabled={!ready} onClick={() => void submit()}>
            {table ? 'Save' : 'Create and refresh'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Name" required error={nameError} hint={!nameError && trimmed ? `Queried as views.${trimmed}` : undefined}>
            <Input value={name} mono placeholder="daily_errors_by_service" onChange={(e) => setName(e.target.value.toLowerCase())} />
          </Field>
          <Field label="Description">
            <Input value={description} placeholder="What the view holds" onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </FormGrid>
        <Field label="Query" required>
          <SqlField sql={sql} onSql={setSql} params={used} onParams={setParams} check={check} rows={9} />
        </Field>
        <FormGrid>
          <Field label="Refresh" hint={`At least every ${MIN_REFRESH_MINUTES} minutes`}>
            <Select
              value={String(refreshMinutes)}
              onChange={(e) => setRefreshMinutes(Number(e.target.value))}
              options={(REFRESH_CHOICES.includes(refreshMinutes) ? REFRESH_CHOICES : [...REFRESH_CHOICES, refreshMinutes].sort((a, b) => a - b)).map((m) => ({
                value: String(m),
                label: `Every ${minutesText(m)}`,
              }))}
            />
          </Field>
          <Field label="Time range of each refresh" hint="Tables the query does not filter on time read this window">
            <Select
              value={rangeMinutes === null ? '' : String(rangeMinutes)}
              onChange={(e) => setRangeMinutes(e.target.value ? Number(e.target.value) : null)}
              options={[{ value: '', label: "Each table's default window" }, ...rangeOptions(rangeMinutes)]}
            />
          </Field>
        </FormGrid>
      </div>
    </Modal>
  );
}
