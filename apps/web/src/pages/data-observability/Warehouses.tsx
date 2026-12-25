import { clsx } from 'clsx';
import { Camera, CircleCheck, CircleX, Database, Pencil, Play, PlugZap, Plus, ShieldCheck, Trash2, TriangleAlert, Warehouse } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import {
  COMPARATORS,
  WAREHOUSE_CHECK_INFO,
  WAREHOUSE_CHECK_TYPES,
  WAREHOUSE_KINDS,
  type CheckResult,
  type Comparator,
  type WarehouseCheck,
  type WarehouseCheckInput,
  type WarehouseCheckType,
  type WarehouseConnection,
  type WarehouseConnectionInput,
  type WarehouseKind,
} from '@shared/dataobs';
import { SECRET_MASK } from '@shared/intake';
import { CodeBlock, DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, FormSection, Input, NumberInput, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { LocationField, LocationTag } from '../../components/location';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton, type BadgeTone } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { DATA_KEY, dataApi, useCheck, useConnection, useConnections, useDataset, useDatasets, type CheckOutcome, type ConnectionTestResult } from './api';
import { IssueTable } from './Issues';
import { NotifyFields, NotifySummary } from './parts';
import { BASE, DataNav, DataSeverityBadge, datasetPath, fmtMinutes, fmtMs, noun, useParam } from './util';

const KIND_META: Record<WarehouseKind, { label: string; port: number }> = {
  postgres: { label: 'PostgreSQL', port: 5432 },
  redshift: { label: 'Amazon Redshift', port: 5439 },
  timescaledb: { label: 'TimescaleDB', port: 5432 },
  cockroachdb: { label: 'CockroachDB', port: 26257 },
};

const SSL_OPTIONS = [
  { value: 'disable', label: 'Disabled' },
  { value: 'require', label: 'Required, no verification' },
  { value: 'verify-full', label: 'Verify certificate and host' },
];

const CONN_STATUS: Record<WarehouseConnection['status'], { label: string; tone: BadgeTone }> = {
  ok: { label: 'Connected', tone: 'emerald' },
  error: { label: 'Error', tone: 'rose' },
  untested: { label: 'Untested', tone: 'neutral' },
};

const CHECK_STATUS: Record<CheckResult['status'], { label: string; tone: BadgeTone }> = {
  pass: { label: 'Pass', tone: 'emerald' },
  fail: { label: 'Fail', tone: 'rose' },
  error: { label: 'Error', tone: 'amber' },
};

const connPath = (id: string) => `${BASE}/warehouses/${id}`;

/** Mirrors the server: datasets created from a connection live in this OpenLineage namespace. */
const connectionNamespace = (c: Pick<WarehouseConnection, 'namespace' | 'kind' | 'host' | 'port'>) =>
  c.namespace || `${c.kind === 'redshift' ? 'redshift' : 'postgres'}://${c.host}:${c.port}`;

function ConnStatusBadge({ connection: c }: { connection: WarehouseConnection }) {
  const m = CONN_STATUS[c.status];
  return (
    <Badge tone={m.tone} title={c.lastError ?? undefined}>
      {m.label}
    </Badge>
  );
}

function CheckStatusBadge({ status, enabled = true }: { status: CheckResult['status'] | null; enabled?: boolean }) {
  if (!enabled) return <Badge tone="slate">Paused</Badge>;
  if (!status) return <Badge tone="neutral">Not run</Badge>;
  const m = CHECK_STATUS[status];
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

function fmtCheckValue(type: WarehouseCheckType, v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  if (type === 'freshness') return fmtMs(v * 1000);
  if (type === 'null_pct') return `${v.toFixed(v < 1 ? 2 : 1)}%`;
  return Number.isInteger(v) ? formatNumber(v) : String(Math.round(v * 1000) / 1000);
}

function checkTarget(c: Pick<WarehouseCheck, 'type' | 'table' | 'column'>): string {
  if (c.type === 'custom_sql') return 'Custom SQL';
  return WAREHOUSE_CHECK_INFO[c.type].needsColumn && c.column ? `${c.table}.${c.column}` : c.table;
}

const checkCondition = (c: Pick<WarehouseCheck, 'type' | 'op' | 'threshold'>) => `${WAREHOUSE_CHECK_INFO[c.type].label.toLowerCase()} ${c.op} ${fmtCheckValue(c.type, c.threshold)}`;

// ------------------------------------------------------------------------------------ connections

/** `warehouses`: every connection; `?check=<id>` (issue links) forwards to the check on its connection. */
export function Connections() {
  useDocumentTitle('Warehouses');
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const [checkId] = useParam('check');
  const forward = useCheck(checkId || null);
  const forwardTo = forward.data?.check.connectionId;
  useEffect(() => {
    if (checkId && forwardTo) navigate(`${connPath(forwardTo)}?check=${checkId}`, { replace: true });
  }, [checkId, forwardTo, navigate]);
  const [editing, setEditing] = useState<WarehouseConnection | 'new' | null>(null);
  const conns = useConnections();
  return (
    <>
      <PageHeader
        icon={<Warehouse />}
        title="Warehouses"
        description="Postgres, Redshift, TimescaleDB and CockroachDB over the Postgres wire protocol. Opsvorn snapshots table schemas into lineage and runs freshness, volume, null and SQL checks that page like any other monitor."
        actions={
          isAdmin && (
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              Add connection
            </Button>
          )
        }
      />
      <DataNav />
      {checkId && forward.isError && (
        <Card className="mb-4 flex items-center gap-2 border-amber-500/30 px-4 py-3 text-[13px] text-amber-200">
          <TriangleAlert className="size-4" />
          That check no longer exists. It may have been deleted with its connection.
        </Card>
      )}
      <QueryState query={conns}>
        {({ connections }) =>
          connections.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Warehouse />}
                title="No warehouses connected"
                description="Add a read-only database user. Every query runs in a READ ONLY transaction with a statement timeout, and only information_schema and the tables you check are read."
                action={
                  isAdmin ? (
                    <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                      Add connection
                    </Button>
                  ) : (
                    <span className="text-xs text-zinc-500">An admin can add a connection.</span>
                  )
                }
              />
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <Table>
                <THead>
                  <TH>Connection</TH>
                  <TH>Status</TH>
                  <TH className="text-right">Tables</TH>
                  <TH className="text-right">Checks</TH>
                  <TH>Last snapshot</TH>
                  <TH className="w-[150px]" />
                </THead>
                <tbody>
                  {connections.map((c) => (
                    <TR key={c.id} onClick={() => navigate(connPath(c.id))}>
                      <TD className="max-w-[420px]">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <KindIcon kind={c.kind} />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-zinc-100">{c.name}</div>
                            <div className="truncate font-mono text-[11px] text-zinc-500">
                              {c.user}@{c.host}:{c.port}/{c.database}
                              <LocationTag id={c.locationId} className="ml-1.5 align-bottom" />
                            </div>
                          </div>
                        </div>
                      </TD>
                      <TD>
                        <div className="flex flex-col items-start gap-0.5">
                          <ConnStatusBadge connection={c} />
                          {c.status === 'error' && c.lastError && <span className="max-w-[260px] truncate text-[11px] text-rose-300/80">{c.lastError}</span>}
                        </div>
                      </TD>
                      <TD className="text-right tabular-nums">{c.lastSnapshotAt ? formatNumber(c.tableCount) : <span className="text-zinc-700">—</span>}</TD>
                      <TD className="text-right tabular-nums">{formatNumber(c.checkCount)}</TD>
                      <TD>
                        <RelativeTime value={c.lastSnapshotAt} fallback="Never" />
                      </TD>
                      <TD onClick={(e) => e.stopPropagation()}>
                        <ConnectionActions connection={c} onEdit={() => setEditing(c)} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </Card>
          )
        }
      </QueryState>
      {editing && (
        <ConnectionModal
          connection={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onCreated={(c) => {
            setEditing(null);
            navigate(connPath(c.id));
          }}
        />
      )}
    </>
  );
}

function KindIcon({ kind }: { kind: WarehouseKind }) {
  return (
    <span
      className="grid size-7 shrink-0 place-items-center rounded-md border border-sky-500/25 bg-sky-500/10 text-sky-300"
      title={KIND_META[kind].label}
      aria-label={KIND_META[kind].label}
    >
      <Database className="size-3.5" />
    </span>
  );
}

function useConnectionActions(c: WarehouseConnection) {
  const test = useAction(() => dataApi.testConnection(c.id), {
    invalidate: [DATA_KEY],
    success: (r) => (r.ok ? `Connected in ${fmtMs(r.latencyMs)}` : ''),
    onSuccess: (r) => {
      if (!r.ok) toast.error(`Connection failed: ${r.error ?? 'unknown error'}`);
    },
  });
  const snapshot = useAction(() => dataApi.snapshot(c.id), {
    invalidate: [DATA_KEY],
    success: (r) => (r.error ? '' : `Snapshot: ${formatNumber(r.tables)} ${noun(r.tables, 'table')}, ${formatNumber(r.changes)} schema ${noun(r.changes, 'change')}`),
    onSuccess: (r) => {
      if (r.error) toast.error(`Snapshot failed: ${r.error}`);
    },
  });
  const remove = useAction(() => dataApi.deleteConnection(c.id), { invalidate: [DATA_KEY], success: `${c.name} deleted` });
  const confirmRemove = async () => {
    const message =
      c.checkCount > 0
        ? `Its ${c.checkCount} ${noun(c.checkCount, 'check')} and their history are deleted and open issues resolved. Datasets from its snapshots stay in lineage.`
        : 'Datasets from its snapshots stay in lineage.';
    if (!(await confirmDialog({ title: `Delete ${c.name}?`, message, confirmLabel: 'Delete', danger: true, typeToConfirm: c.checkCount > 0 ? c.name : undefined }))) return false;
    try {
      await remove.mutateAsync();
      return true;
    } catch {
      return false;
    }
  };
  return { test, snapshot, remove, confirmRemove };
}

function ConnectionActions({ connection: c, onEdit }: { connection: WarehouseConnection; onEdit: () => void }) {
  const canRun = useCan('responder');
  const isAdmin = useCan('admin');
  const { test, snapshot, confirmRemove } = useConnectionActions(c);
  return (
    <div className="flex items-center justify-end gap-1">
      {canRun && (
        <>
          <IconButton label="Test connection" size="sm" onClick={() => test.mutate()} disabled={test.isPending}>
            <PlugZap className={clsx('size-3.5', test.isPending && 'animate-pulse')} />
          </IconButton>
          <IconButton label="Snapshot schemas now" size="sm" onClick={() => snapshot.mutate()} disabled={snapshot.isPending}>
            <Camera className={clsx('size-3.5', snapshot.isPending && 'animate-pulse')} />
          </IconButton>
        </>
      )}
      {isAdmin && (
        <>
          <IconButton label="Edit" size="sm" onClick={onEdit}>
            <Pencil className="size-3.5" />
          </IconButton>
          <IconButton label="Delete" size="sm" onClick={() => void confirmRemove()}>
            <Trash2 className="size-3.5" />
          </IconButton>
        </>
      )}
    </div>
  );
}

function toConnectionInput(c: WarehouseConnection | null): WarehouseConnectionInput {
  if (!c) return { name: '', kind: 'postgres', locationId: null, host: '', port: 5432, database: '', user: '', password: '', ssl: 'require', namespace: '', schemas: [], snapshotEveryMinutes: 360 };
  return {
    name: c.name,
    kind: c.kind,
    locationId: c.locationId,
    host: c.host,
    port: c.port,
    database: c.database,
    user: c.user,
    password: c.hasPassword ? SECRET_MASK : '',
    ssl: c.ssl,
    namespace: c.namespace,
    schemas: c.schemas,
    snapshotEveryMinutes: c.snapshotEveryMinutes,
  };
}

function ConnectionModal({ connection, onClose, onCreated }: { connection: WarehouseConnection | null; onClose: () => void; onCreated: (c: WarehouseConnection) => void }) {
  const [form, setForm] = useState<WarehouseConnectionInput>(() => toConnectionInput(connection));
  const set = (patch: Partial<WarehouseConnectionInput>) => setForm((f) => ({ ...f, ...patch }));
  const defaultNamespace = connectionNamespace({ ...form, namespace: '', host: form.host || 'warehouse.internal' });
  const save = useAction(() => (connection ? dataApi.updateConnection(connection.id, form) : dataApi.createConnection(form)), {
    invalidate: [DATA_KEY],
    success: connection ? 'Connection saved' : 'Connection added',
    onSuccess: (r) => (connection ? onClose() : onCreated(r.connection)),
  });
  const test = useAction(() => dataApi.testSettings({ ...form, ...(connection ? { id: connection.id } : {}) }), { silent: true });
  const missing = !form.name.trim() || !form.host.trim() || !form.database.trim() || !form.user.trim();
  const pickKind = (kind: WarehouseKind) => set({ kind, port: form.port === KIND_META[form.kind].port ? KIND_META[kind].port : form.port });
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Warehouse />}
      title={connection ? `Edit ${connection.name}` : 'Add a warehouse connection'}
      description="Use a dedicated read-only user. The password is encrypted at rest and never sent back to the browser."
      footer={
        <>
          <Button variant="ghost" onClick={() => test.mutate()} loading={test.isPending} disabled={missing} icon={<PlugZap />}>
            Test settings
          </Button>
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={missing}>
            {connection ? 'Save' : 'Add connection'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!missing) save.mutate();
        }}
      >
        <FormGrid cols={2}>
          <Field label="Name" required>
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Analytics warehouse" maxLength={200} autoFocus />
          </Field>
          <Field label="Engine">
            <Select value={form.kind} onChange={(e) => pickKind(e.target.value as WarehouseKind)} options={WAREHOUSE_KINDS.map((k) => ({ value: k, label: KIND_META[k].label }))} />
          </Field>
        </FormGrid>
        <FormGrid cols={3}>
          <Field label="Host" required className="sm:col-span-2">
            <Input value={form.host} onChange={(e) => set({ host: e.target.value.trim() })} placeholder="warehouse.internal" mono maxLength={255} />
          </Field>
          <Field label="Port">
            <NumberInput value={form.port} onChange={(v) => set({ port: v ?? KIND_META[form.kind].port })} min={1} max={65535} />
          </Field>
        </FormGrid>
        <FormGrid cols={3}>
          <Field label="Database" required>
            <Input value={form.database} onChange={(e) => set({ database: e.target.value.trim() })} placeholder="analytics" mono maxLength={200} />
          </Field>
          <Field label="User" required>
            <Input value={form.user} onChange={(e) => set({ user: e.target.value.trim() })} placeholder="opsvorn_reader" mono maxLength={200} autoComplete="off" />
          </Field>
          <Field label="Password" hint={connection?.hasPassword ? 'Leave as is to keep the stored password.' : undefined}>
            <Input
              type="password"
              value={form.password ?? ''}
              onFocus={(e) => e.target.value === SECRET_MASK && e.target.select()}
              onChange={(e) => set({ password: e.target.value })}
              autoComplete="new-password"
              maxLength={1000}
            />
          </Field>
        </FormGrid>
        <LocationField value={form.locationId ?? null} onChange={(locationId) => set({ locationId })} />
        <FormGrid cols={2}>
          <Field label="TLS">
            <Select value={form.ssl} onChange={(e) => set({ ssl: e.target.value as WarehouseConnectionInput['ssl'] })} options={SSL_OPTIONS} />
          </Field>
          <Field label="Snapshot schemas every" hint="0 turns scheduled snapshots off.">
            <NumberInput value={form.snapshotEveryMinutes} onChange={(v) => set({ snapshotEveryMinutes: v ?? 0 })} min={0} max={7 * 1440} suffix="min" />
          </Field>
        </FormGrid>
        <FormSection title="Lineage" description="Snapshots create one dataset per table so warehouse tables join the OpenLineage graph from Airflow, dbt and Spark.">
          <Field label="Schemas" hint="Empty means every schema except pg_catalog and information_schema.">
            <TagInput value={form.schemas} onChange={(schemas) => set({ schemas })} placeholder="public, analytics…" max={50} />
          </Field>
          <Field
            label="Dataset namespace"
            hint={`Match the namespace your OpenLineage producers report for this database. Default: ${defaultNamespace}`}
          >
            <Input value={form.namespace ?? ''} onChange={(e) => set({ namespace: e.target.value.trim() })} placeholder={defaultNamespace} mono maxLength={300} />
          </Field>
        </FormSection>
        <button type="submit" hidden />
      </form>
      {(test.data || test.error) && <TestResult result={test.data} error={test.error} />}
    </Modal>
  );
}

function TestResult({ result, error }: { result?: ConnectionTestResult; error: Error | null }) {
  const ok = Boolean(result?.ok);
  return (
    <div
      className={clsx(
        'mt-5 flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[13px]',
        ok ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-200' : 'border-rose-500/30 bg-rose-500/5 text-rose-200',
      )}
    >
      {ok ? <CircleCheck className="mt-0.5 size-4 shrink-0" /> : <CircleX className="mt-0.5 size-4 shrink-0" />}
      <div className="min-w-0">
        {ok && result ? (
          <>
            <div className="font-medium">Connected in {fmtMs(result.latencyMs)}</div>
            <div className="mt-0.5 text-xs text-zinc-400">
              {result.version && <span className="font-mono">{result.version}</span>}
              {result.tables !== null && (
                <span>
                  {result.version ? ' · ' : ''}
                  {formatNumber(result.tables)} {noun(result.tables, 'table')} visible
                </span>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="font-medium">Could not connect</div>
            <div className="mt-0.5 break-words text-xs text-rose-200/80">{result?.error ?? (error ? errorMessage(error) : 'Unknown error')}</div>
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------- connection detail

/** `warehouses/:id`: one connection with its checks; `?check=<id>` opens a check's history. */
export function ConnectionDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const query = useConnection(id);
  const name = query.data?.connection.name;
  useDocumentTitle(name ? `${name} · Warehouses` : 'Warehouse');
  const canEdit = useCan('responder');
  const isAdmin = useCan('admin');
  const [checkId, setCheckId] = useParam('check');
  const [editingConn, setEditingConn] = useState(false);
  const [editing, setEditing] = useState<WarehouseCheck | 'new' | null>(null);
  return (
    <QueryState query={query}>
      {({ connection: c, checks }) => (
        <>
          <PageHeader
            back={{ to: `${BASE}/warehouses`, label: 'Warehouses' }}
            icon={<Warehouse />}
            title={c.name}
            description={
              <span className="font-mono text-xs">
                {KIND_META[c.kind].label} · {c.user}@{c.host}:{c.port}/{c.database}
              </span>
            }
            meta={
              <>
                <ConnStatusBadge connection={c} />
                <LocationTag id={c.locationId} className="text-xs" />
              </>
            }
            actions={<DetailActions connection={c} onEdit={() => setEditingConn(true)} onDeleted={() => navigate(`${BASE}/warehouses`)} />}
          />
          {c.status === 'error' && c.lastError && (
            <Card className="mb-4 flex items-start gap-2.5 border-rose-500/30 bg-rose-500/5 px-4 py-3 text-[13px] text-rose-200">
              <CircleX className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0">
                <div className="font-medium">The last connection attempt failed</div>
                <div className="mt-0.5 break-words font-mono text-xs text-rose-200/80">{c.lastError}</div>
              </div>
            </Card>
          )}
          <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Tables" value={c.lastSnapshotAt ? formatNumber(c.tableCount) : '—'} sub={c.schemas.length ? c.schemas.join(', ') : 'all schemas'} />
            <Stat
              label="Checks"
              value={formatNumber(checks.length)}
              sub={`${checks.filter((k) => k.enabled && k.lastStatus === 'fail').length} failing`}
              tone={checks.some((k) => k.enabled && k.lastStatus === 'fail') ? 'rose' : 'neutral'}
            />
            <Stat label="Last snapshot" value={<RelativeTime value={c.lastSnapshotAt} fallback="Never" />} sub={c.snapshotEveryMinutes ? `every ${fmtMinutes(c.snapshotEveryMinutes)}` : 'scheduled snapshots off'} />
            <Stat label="Last tested" value={<RelativeTime value={c.lastTestedAt} fallback="Never" />} sub={<span className="font-mono">{connectionNamespace(c)}</span>} />
          </div>
          <SectionCard
            title="Checks"
            description="SQL assertions on a schedule. A failure opens an issue and pages like a monitor; a check that cannot run pages after three consecutive errors."
            icon={<ShieldCheck />}
            bodyClassName="p-0"
            actions={
              canEdit && (
                <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                  Add check
                </Button>
              )
            }
          >
            {checks.length === 0 ? (
              <EmptyState
                compact
                icon={<ShieldCheck />}
                title="No checks yet"
                description="Freshness of a timestamp column, row counts, null rates, distinct counts, min and max, or any SQL that returns violating rows."
                action={
                  canEdit && (
                    <Button size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
                      Add a check
                    </Button>
                  )
                }
              />
            ) : (
              <Table>
                <THead>
                  <TH>Check</TH>
                  <TH>Condition</TH>
                  <TH className="text-right">Last value</TH>
                  <TH>Status</TH>
                  <TH>Last run</TH>
                  <TH>Notifies</TH>
                  <TH className="w-[150px]" />
                </THead>
                <tbody>
                  {checks.map((k) => (
                    <TR key={k.id} onClick={() => setCheckId(k.id)} selected={checkId === k.id}>
                      <TD className="max-w-[360px]">
                        <div className="truncate font-medium text-zinc-100">{k.name}</div>
                        <div className="truncate font-mono text-[11px] text-zinc-500">{checkTarget(k)}</div>
                      </TD>
                      <TD className="text-xs text-zinc-400">
                        {checkCondition(k)}
                        <div className="text-[11px] text-zinc-600">every {fmtMinutes(k.everyMinutes)}</div>
                      </TD>
                      <TD className="text-right font-mono text-xs tabular-nums text-zinc-200">{fmtCheckValue(k.type, k.lastValue)}</TD>
                      <TD>
                        <div className="flex flex-col items-start gap-0.5">
                          <CheckStatusBadge status={k.lastStatus} enabled={k.enabled} />
                          {k.lastStatus && k.lastStatus !== 'pass' && k.lastMessage && <span className="max-w-[240px] truncate text-[11px] text-zinc-500">{k.lastMessage}</span>}
                        </div>
                      </TD>
                      <TD>
                        <RelativeTime value={k.lastRunAt} fallback="Never" />
                      </TD>
                      <TD>
                        <NotifySummary serviceId={k.serviceId} channelIds={k.channelIds} />
                      </TD>
                      <TD onClick={(e) => e.stopPropagation()}>
                        {(k.type !== 'custom_sql' || isAdmin) && <CheckActions check={k} onEdit={() => setEditing(k)} />}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </SectionCard>
          {editingConn && <ConnectionModal connection={c} onClose={() => setEditingConn(false)} onCreated={() => setEditingConn(false)} />}
          {editing && <CheckEditor connection={c} check={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={(k) => (editing === 'new' ? setCheckId(k.id) : undefined)} />}
          {checkId && !editing && (
            <CheckDetailModal
              id={checkId}
              onClose={() => setCheckId(null)}
              onEdit={(k) => {
                setEditing(k);
              }}
            />
          )}
        </>
      )}
    </QueryState>
  );
}

function DetailActions({ connection: c, onEdit, onDeleted }: { connection: WarehouseConnection; onEdit: () => void; onDeleted: () => void }) {
  const canRun = useCan('responder');
  const isAdmin = useCan('admin');
  const { test, snapshot, confirmRemove } = useConnectionActions(c);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canRun && (
        <>
          <Button size="sm" icon={<PlugZap />} onClick={() => test.mutate()} loading={test.isPending}>
            Test
          </Button>
          <Button size="sm" icon={<Camera />} onClick={() => snapshot.mutate()} loading={snapshot.isPending}>
            Snapshot now
          </Button>
        </>
      )}
      {isAdmin && (
        <>
          <Button size="sm" icon={<Pencil />} onClick={onEdit}>
            Edit
          </Button>
          <IconButton
            label="Delete connection"
            onClick={async () => {
              if (await confirmRemove()) onDeleted();
            }}
          >
            <Trash2 className="size-4" />
          </IconButton>
        </>
      )}
    </div>
  );
}

function CheckActions({ check: k, onEdit }: { check: WarehouseCheck; onEdit: () => void }) {
  const toggle = useAction((enabled: boolean) => dataApi.updateCheck(k.id, { ...toCheckInput(k), enabled }), {
    invalidate: [DATA_KEY],
    success: (_, enabled) => (enabled ? `${k.name} resumed` : `${k.name} paused`),
  });
  const run = useAction(() => dataApi.runCheck(k.id), {
    invalidate: [DATA_KEY],
    success: (r) => `${k.name}: ${CHECK_STATUS[r.result.status].label.toLowerCase()} (${fmtCheckValue(k.type, r.result.value)})`,
  });
  const remove = useAction(() => dataApi.deleteCheck(k.id), { invalidate: [DATA_KEY], success: 'Check deleted' });
  return (
    <div className="flex items-center justify-end gap-1">
      <Toggle size="sm" checked={toggle.isPending ? Boolean(toggle.variables) : k.enabled} onChange={(v) => toggle.mutate(v)} disabled={toggle.isPending} />
      <IconButton label="Run now" size="sm" onClick={() => run.mutate()} disabled={run.isPending}>
        <Play className={clsx('size-3.5', run.isPending && 'animate-pulse')} />
      </IconButton>
      <IconButton label="Edit" size="sm" onClick={onEdit}>
        <Pencil className="size-3.5" />
      </IconButton>
      <IconButton
        label="Delete"
        size="sm"
        onClick={async () => {
          if (await confirmDialog({ title: `Delete ${k.name}?`, message: 'Its results are deleted and open issues resolved.', confirmLabel: 'Delete', danger: true })) remove.mutate();
        }}
      >
        <Trash2 className="size-3.5" />
      </IconButton>
    </div>
  );
}

// ------------------------------------------------------------------------------------ check editor

function toCheckInput(k: WarehouseCheck): WarehouseCheckInput {
  return {
    connectionId: k.connectionId,
    name: k.name,
    type: k.type,
    table: k.table,
    column: k.column,
    sql: k.sql,
    op: k.op,
    threshold: k.threshold,
    everyMinutes: k.everyMinutes,
    enabled: k.enabled,
    severity: k.severity,
    serviceId: k.serviceId,
    channelIds: k.channelIds,
  };
}

const DEFAULT_THRESHOLD: Record<WarehouseCheckType, number> = {
  freshness: 6 * 3600,
  row_count: 1,
  null_pct: 1,
  distinct_count: 1,
  min: 0,
  max: 0,
  custom_sql: 0,
};

function newCheck(connectionId: string): WarehouseCheckInput {
  return {
    connectionId,
    name: '',
    type: 'freshness',
    table: '',
    column: '',
    sql: '',
    op: WAREHOUSE_CHECK_INFO.freshness.defaultOp,
    threshold: DEFAULT_THRESHOLD.freshness,
    everyMinutes: 60,
    enabled: true,
    severity: 'warning',
    serviceId: null,
    channelIds: [],
  };
}

function suggestCheckName(f: WarehouseCheckInput): string {
  const label = WAREHOUSE_CHECK_INFO[f.type].label;
  if (f.type === 'custom_sql') return label;
  const target = WAREHOUSE_CHECK_INFO[f.type].needsColumn && f.column ? `${f.table}.${f.column}` : f.table;
  return target ? `${label}: ${target}` : label;
}

function CheckEditor({ connection: c, check, onClose, onSaved }: { connection: WarehouseConnection; check: WarehouseCheck | null; onClose: () => void; onSaved: (k: WarehouseCheck) => void }) {
  const isAdmin = useCan('admin');
  const [form, setForm] = useState<WarehouseCheckInput>(() => (check ? toCheckInput(check) : newCheck(c.id)));
  const set = (patch: Partial<WarehouseCheckInput>) => setForm((f) => ({ ...f, ...patch }));
  const info = WAREHOUSE_CHECK_INFO[form.type];
  const suggested = suggestCheckName(form);
  const body: WarehouseCheckInput = { ...form, name: form.name.trim() || suggested, column: info.needsColumn ? form.column : '', sql: form.type === 'custom_sql' ? form.sql : '' };
  const missing = form.type === 'custom_sql' ? !form.sql.trim() : !form.table.trim() || (info.needsColumn && !form.column.trim());

  const ns = connectionNamespace(c);
  const datasets = useDatasets({ q: ns, limit: 500, sort: 'name' });
  const tables = useMemo(() => {
    const prefix = `${c.database}.`;
    return (datasets.data?.datasets ?? []).filter((d) => d.namespace === ns).map((d) => ({ id: d.id, table: d.name.startsWith(prefix) ? d.name.slice(prefix.length) : d.name }));
  }, [datasets.data, ns, c.database]);
  const tableKey = form.table.includes('.') ? form.table : `public.${form.table}`;
  const tableDataset = tables.find((t) => t.table === tableKey || t.table === form.table);
  const columns = useDataset(info.needsColumn && tableDataset ? tableDataset.id : '').data?.fields ?? [];

  const save = useAction(() => (check ? dataApi.updateCheck(check.id, body) : dataApi.createCheck(body)), {
    invalidate: [DATA_KEY],
    success: check ? 'Check saved' : 'Check added',
    onSuccess: (r) => {
      onClose();
      onSaved(r.check);
    },
  });
  const preview = useAction(() => dataApi.previewCheck(body), { silent: true });
  const pickType = (type: WarehouseCheckType) =>
    set({ type, op: WAREHOUSE_CHECK_INFO[type].defaultOp, threshold: type === form.type ? form.threshold : DEFAULT_THRESHOLD[type], column: WAREHOUSE_CHECK_INFO[type].needsColumn ? form.column : '' });

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<ShieldCheck />}
      title={check ? `Edit ${check.name}` : `Add a check on ${c.name}`}
      description="Checks run in a READ ONLY transaction with a statement timeout. Run the query to see the value before saving."
      footer={
        <>
          <Button variant="ghost" icon={<Play />} onClick={() => preview.mutate()} loading={preview.isPending} disabled={missing}>
            Run query
          </Button>
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={missing}>
            {check ? 'Save' : 'Add check'}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <FormSection title="What to measure">
          <FormGrid cols={2}>
            <Field label="Check type" hint={info.hint}>
              <Select
                value={form.type}
                onChange={(e) => pickType(e.target.value as WarehouseCheckType)}
                options={WAREHOUSE_CHECK_TYPES.map((t) => ({
                  value: t,
                  label: t === 'custom_sql' && !isAdmin ? `${WAREHOUSE_CHECK_INFO[t].label} (admin only)` : WAREHOUSE_CHECK_INFO[t].label,
                  disabled: t === 'custom_sql' && !isAdmin,
                }))}
              />
            </Field>
            {form.type !== 'custom_sql' && (
              <Field label="Table" required hint="schema.table; public is assumed without a schema.">
                <Input value={form.table} onChange={(e) => set({ table: e.target.value.trim() })} placeholder="public.orders" mono list="opsvorn-wh-tables" maxLength={400} />
                <datalist id="opsvorn-wh-tables">
                  {tables.map((t) => (
                    <option key={t.id} value={t.table} />
                  ))}
                </datalist>
              </Field>
            )}
          </FormGrid>
          {info.needsColumn && (
            <Field label={form.type === 'freshness' ? 'Timestamp column' : 'Column'} required>
              <Input value={form.column} onChange={(e) => set({ column: e.target.value.trim() })} placeholder={form.type === 'freshness' ? 'updated_at' : 'customer_id'} mono list="opsvorn-wh-columns" maxLength={200} />
              <datalist id="opsvorn-wh-columns">
                {columns.map((col) => (
                  <option key={col.name} value={col.name} label={col.type} />
                ))}
              </datalist>
            </Field>
          )}
          {form.type === 'custom_sql' && (
            <Field label="SQL" required hint="One SELECT statement. Every row it returns is a violation; up to 10 are kept as samples.">
              <Textarea
                mono
                rows={7}
                value={form.sql}
                onChange={(e) => set({ sql: e.target.value })}
                placeholder={"SELECT order_id, amount\nFROM public.orders\nWHERE amount < 0"}
                maxLength={20_000}
                spellCheck={false}
              />
            </Field>
          )}
        </FormSection>
        <FormSection title="Condition" description={`Passes while the measured value (${info.unit}) satisfies the comparison.`}>
          <FormGrid cols={3}>
            <Field label="Operator">
              <Select value={form.op} onChange={(e) => set({ op: e.target.value as Comparator })} options={COMPARATORS.map((o) => ({ value: o, label: o }))} />
            </Field>
            <Field label="Threshold" hint={form.type === 'freshness' ? `= ${fmtMs(form.threshold * 1000)}` : undefined}>
              <NumberInput
                value={form.threshold}
                onChange={(v) => set({ threshold: v ?? 0 })}
                step={form.type === 'null_pct' ? 0.1 : 1}
                suffix={form.type === 'freshness' ? 'sec' : form.type === 'null_pct' ? '%' : form.type === 'custom_sql' ? 'rows' : undefined}
              />
            </Field>
            <Field label="Run every">
              <NumberInput value={form.everyMinutes} onChange={(v) => set({ everyMinutes: v ?? 60 })} min={1} max={7 * 1440} suffix="min" />
            </Field>
          </FormGrid>
        </FormSection>
        <FormSection title="Notify" description="A failing check opens an issue; a service pages its on-call through the escalation policy.">
          <NotifyFields value={form} onChange={set} />
          <FormGrid cols={2}>
            <Field label="Check name">
              <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder={suggested} maxLength={200} />
            </Field>
            <div className="flex items-end pb-1">
              <Toggle checked={form.enabled} onChange={(enabled) => set({ enabled })} label="Enabled" description="Paused checks keep their history but never run." />
            </div>
          </FormGrid>
        </FormSection>
        {(preview.data || preview.error) && <PreviewResult type={form.type} result={preview.data} error={preview.error} />}
      </div>
    </Modal>
  );
}

function PreviewResult({ type, result, error }: { type: WarehouseCheckType; result?: CheckOutcome & { sql: string }; error: Error | null }) {
  if (!result) {
    return (
      <div className="flex items-start gap-2.5 rounded-lg border border-rose-500/30 bg-rose-500/5 px-3 py-2.5 text-[13px] text-rose-200">
        <CircleX className="mt-0.5 size-4 shrink-0" />
        <span className="break-words">{error ? errorMessage(error) : 'The query failed'}</span>
      </div>
    );
  }
  return (
    <div className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
      <div className="flex flex-wrap items-center gap-3">
        <CheckStatusBadge status={result.status} />
        <span className="font-mono text-lg tabular-nums text-zinc-50">{fmtCheckValue(type, result.value)}</span>
        <span className="text-xs text-zinc-500">in {fmtMs(result.durationMs)}</span>
      </div>
      {result.message && <p className="text-[13px] text-zinc-300">{result.message}</p>}
      <CodeBlock code={result.sql} label="Query" wrap />
      {result.samples.length > 0 && <Samples samples={result.samples} />}
    </div>
  );
}

function Samples({ samples }: { samples: Array<Record<string, string>> }) {
  const cols = [...new Set(samples.flatMap((s) => Object.keys(s)))].slice(0, 12);
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800">
      <div className="border-b border-zinc-800 px-3 py-1.5 text-[11px] font-medium text-zinc-500">
        {samples.length} sample {noun(samples.length, 'row')}
      </div>
      <Table>
        <THead>
          {cols.map((col) => (
            <TH key={col} className="font-mono normal-case">
              {col}
            </TH>
          ))}
        </THead>
        <tbody>
          {samples.map((s, i) => (
            <tr key={i} className="border-t border-zinc-800/60">
              {cols.map((col) => (
                <td key={col} className="max-w-[220px] truncate px-3 py-1.5 font-mono text-[11px] text-zinc-300" title={s[col]}>
                  {s[col] ?? <span className="text-zinc-600">null</span>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

// ------------------------------------------------------------------------------------ check detail

function CheckDetailModal({ id, onClose, onEdit }: { id: string; onClose: () => void; onEdit: (k: WarehouseCheck) => void }) {
  const query = useCheck(id);
  const isAdmin = useCan('admin');
  const canEdit = useCan('responder');
  const run = useAction(() => dataApi.runCheck(id), {
    invalidate: [DATA_KEY],
    success: (r) => `${r.check.name}: ${CHECK_STATUS[r.result.status].label.toLowerCase()} (${fmtCheckValue(r.check.type, r.result.value)})`,
  });
  const k = query.data?.check;
  const mayChange = canEdit && k && (k.type !== 'custom_sql' || isAdmin);
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<ShieldCheck />}
      title={k?.name ?? 'Check'}
      description={k ? `${WAREHOUSE_CHECK_INFO[k.type].label} on ${k.connectionName}` : undefined}
      footer={
        mayChange && k ? (
          <>
            <Button icon={<Pencil />} onClick={() => onEdit(k)}>
              Edit
            </Button>
            <Button variant="primary" icon={<Play />} onClick={() => run.mutate()} loading={run.isPending}>
              Run now
            </Button>
          </>
        ) : undefined
      }
    >
      <QueryState query={query}>
        {({ check, results, issues }) => {
          const latest = results[0];
          return (
            <div className="space-y-5">
              <div className="grid gap-4 md:grid-cols-[1fr_280px]">
                <DescriptionList
                  items={[
                    ['Status', <CheckStatusBadge status={check.lastStatus} enabled={check.enabled} />],
                    check.type === 'custom_sql' ? null : ['Target', <span className="font-mono text-xs">{checkTarget(check)}</span>],
                    ['Condition', `${checkCondition(check)}, every ${fmtMinutes(check.everyMinutes)}`],
                    ['Last value', <span className="font-mono">{fmtCheckValue(check.type, check.lastValue)}</span>],
                    check.lastMessage ? ['Last message', check.lastMessage] : null,
                    ['Severity', <DataSeverityBadge severity={check.severity} />],
                    ['Notifies', <NotifySummary serviceId={check.serviceId} channelIds={check.channelIds} />],
                    check.datasetId
                      ? [
                          'Dataset',
                          <Link to={datasetPath(check.datasetId)} className="text-accent-300 hover:text-accent-200">
                            View in lineage and history
                          </Link>,
                        ]
                      : null,
                  ]}
                />
                <ValueHistory type={check.type} results={results} threshold={check.threshold} />
              </div>
              {check.type === 'custom_sql' && <CodeBlock code={check.sql} label="SQL" wrap />}
              {latest && latest.samples.length > 0 && (
                <div>
                  <div className="mb-1.5 text-xs font-medium text-zinc-400">
                    Violations from the last run, <RelativeTime value={latest.at} />
                  </div>
                  <Samples samples={latest.samples} />
                </div>
              )}
              <SectionCard title="Results" description="The last 100 runs." bodyClassName="p-0">
                {results.length === 0 ? (
                  <EmptyState compact icon={<Play />} title="Not run yet" description="Checks run on their schedule; use Run now to run one immediately." />
                ) : (
                  <div className="max-h-[320px] overflow-y-auto">
                    <Table>
                      <THead>
                        <TH>When</TH>
                        <TH>Status</TH>
                        <TH className="text-right">Value</TH>
                        <TH className="text-right">Took</TH>
                        <TH>Message</TH>
                      </THead>
                      <tbody>
                        {results.map((r) => (
                          <TR key={r.id}>
                            <TD className="whitespace-nowrap text-xs text-zinc-400" title={formatDateTime(r.at)}>
                              <RelativeTime value={r.at} />
                            </TD>
                            <TD>
                              <CheckStatusBadge status={r.status} />
                            </TD>
                            <TD className="text-right font-mono text-xs tabular-nums">{fmtCheckValue(check.type, r.value)}</TD>
                            <TD className="text-right text-xs tabular-nums text-zinc-500">{fmtMs(r.durationMs)}</TD>
                            <TD className="max-w-[360px] truncate text-xs text-zinc-400" title={r.message}>
                              {r.message}
                            </TD>
                          </TR>
                        ))}
                      </tbody>
                    </Table>
                  </div>
                )}
              </SectionCard>
              {issues.length > 0 && (
                <SectionCard title="Issues" bodyClassName="p-0">
                  <IssueTable issues={issues} />
                </SectionCard>
              )}
            </div>
          );
        }}
      </QueryState>
    </Modal>
  );
}

/** Measured values over time with the threshold line; failing runs are rose dots. */
function ValueHistory({ type, results, threshold }: { type: WarehouseCheckType; results: CheckResult[]; threshold: number }) {
  const points = results
    .filter((r) => r.value !== null && Number.isFinite(r.value))
    .map((r) => ({ t: Date.parse(r.at), v: r.value as number, status: r.status }))
    .reverse();
  if (points.length < 2) {
    return <div className="grid h-[132px] place-items-center rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-600">History appears after a few runs</div>;
  }
  const W = 280;
  const H = 132;
  const P = 10;
  const t0 = points[0]!.t;
  const t1 = points[points.length - 1]!.t;
  const vals = [...points.map((p) => p.v), threshold];
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (hi === lo) {
    hi += 1;
    lo -= 1;
  }
  const x = (t: number) => P + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * P);
  const y = (v: number) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-2">
      <div className="mb-1 flex items-center justify-between px-1 text-[11px] text-zinc-500">
        <span>{WAREHOUSE_CHECK_INFO[type].unit}</span>
        <span className="text-amber-300/80">threshold {fmtCheckValue(type, threshold)}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[110px] w-full" preserveAspectRatio="none" role="img" aria-label="Value history">
        <line x1={P} x2={W - P} y1={y(threshold)} y2={y(threshold)} className="stroke-amber-400/60" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
        <path d={line} fill="none" className="stroke-accent-400" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        {points.map((p, i) => (
          <circle key={i} cx={x(p.t)} cy={y(p.v)} r={p.status === 'pass' ? 1.6 : 2.6} className={p.status === 'pass' ? 'fill-accent-300' : p.status === 'fail' ? 'fill-rose-400' : 'fill-amber-400'}>
            <title>{`${formatDateTime(new Date(p.t).toISOString())}: ${fmtCheckValue(type, p.v)}`}</title>
          </circle>
        ))}
      </svg>
    </div>
  );
}
