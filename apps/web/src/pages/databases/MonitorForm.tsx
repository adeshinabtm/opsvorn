import { clsx } from 'clsx';
import { AlertTriangle, BarChart3, CircleSlash, Clock, Columns3, Table2 } from 'lucide-react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { DBM_MONITOR_LABELS, type DbmColumn, type DbmMonitor, type DbmMonitorConfig, type DbmMonitorInput, type DbmMonitorKind } from '@shared/dbm';
import { Field, FormGrid, Input, MultiSelect, NumberInput, Select, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { ProviderIcon, providerLabel } from '../../components/ProviderFields';
import { Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatBytes, countOf, pluralize } from '../../lib/format';
import { useAction, useChannels, useProviders, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { dbmApi, useDbmInstances, useDbmTables } from './api';
import { MONITOR_STATE, busiestInstance, monitorPath, useDbmLink } from './util';

const KINDS: Array<{ kind: DbmMonitorKind; icon: ReactNode; description: string }> = [
  { kind: 'freshness', icon: <Clock />, description: 'Alert when new rows stop arriving.' },
  { kind: 'volume', icon: <BarChart3 />, description: 'Alert when the row count leaves its normal range.' },
  { kind: 'schema', icon: <Columns3 />, description: 'Notice added, dropped or retyped columns.' },
  { kind: 'null_rate', icon: <CircleSlash />, description: 'Alert when too many rows miss a value.' },
];

const INTERVALS = [
  { value: 60, label: 'Every minute' },
  { value: 300, label: 'Every 5 minutes' },
  { value: 900, label: 'Every 15 minutes' },
  { value: 1800, label: 'Every 30 minutes' },
  { value: 3600, label: 'Every hour' },
  { value: 21_600, label: 'Every 6 hours' },
  { value: 86_400, label: 'Every day' },
];

const SEVERITIES = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'warning', label: 'Warning' },
  { value: 'info', label: 'Info' },
] as const;

type Severity = DbmMonitor['severity'];

const isTimeType = (type: string) => /timestamp|^date$/i.test(type);

/** The column most likely to say when a row arrived: created_at over updated_at over any other timestamp. */
function guessTimeColumn(columns: DbmColumn[]): string {
  const times = columns.filter((c) => isTimeType(c.type));
  const named = (re: RegExp) => times.find((c) => re.test(c.name))?.name;
  return named(/^(created|inserted|added|posted|received|occurred|event)_?(at|on|time|ts)$/i) ?? named(/_(at|time|ts)$/i) ?? times[0]?.name ?? '';
}

/** Same default name the server gives a monitor without one. */
function defaultName(kind: DbmMonitorKind, schema: string, table: string, column: string): string {
  if (!table) return `${DBM_MONITOR_LABELS[kind]} of …`;
  const target = `${schema === 'public' ? '' : `${schema}.`}${table}`;
  return `${DBM_MONITOR_LABELS[kind]} of ${target}${column && kind !== 'volume' ? ` (${column})` : ''}`;
}

export function MonitorForm({
  monitor,
  open,
  onClose,
  defaultInstanceId,
}: {
  monitor?: DbmMonitor | null;
  open: boolean;
  onClose: () => void;
  defaultInstanceId?: string;
}) {
  if (!open) return null;
  return <MonitorFormModal monitor={monitor ?? null} onClose={onClose} defaultInstanceId={defaultInstanceId} />;
}

function MonitorFormModal({ monitor, onClose, defaultInstanceId }: { monitor: DbmMonitor | null; onClose: () => void; defaultInstanceId?: string }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  const instances = useDbmInstances();
  const services = useServices();
  const channels = useChannels();
  const providers = useProviders();
  const c = monitor?.config ?? {};

  const [kind, setKind] = useState<DbmMonitorKind>(monitor?.kind ?? 'freshness');
  const [instancePick, setInstancePick] = useState(monitor?.instanceId ?? defaultInstanceId ?? '');
  const [database, setDatabase] = useState(monitor?.database ?? '');
  const [schema, setSchema] = useState(monitor?.schema ?? 'public');
  const [table, setTable] = useState(monitor?.table ?? '');
  const [column, setColumn] = useState(monitor?.column ?? '');
  const [maxAgeMinutes, setMaxAgeMinutes] = useState<number | null>(c.maxAgeMinutes ?? 60);
  const [sensitivity, setSensitivity] = useState<number | null>(c.sensitivity ?? 3);
  const [minRows, setMinRows] = useState<number | null>(c.minRows ?? null);
  const [maxRows, setMaxRows] = useState<number | null>(c.maxRows ?? null);
  const [estimate, setEstimate] = useState(c.estimate ?? false);
  const [maxNullPct, setMaxNullPct] = useState<number | null>(c.maxNullPct ?? 5);
  const [windowColumn, setWindowColumn] = useState(c.windowColumn ?? '');
  const [windowMinutes, setWindowMinutes] = useState<number | null>(c.windowMinutes ?? 60);
  const [alertOnChange, setAlertOnChange] = useState(c.alertOnChange ?? false);
  const [name, setName] = useState(monitor?.name ?? '');
  const [intervalSec, setIntervalSec] = useState(monitor?.intervalSec ?? 300);
  const [severity, setSeverity] = useState<Severity>(monitor?.severity ?? 'warning');
  const [serviceId, setServiceId] = useState(monitor?.serviceId ?? '');
  const [channelIds, setChannelIds] = useState<string[]>(monitor?.channelIds ?? []);
  const [enabled, setEnabled] = useState(monitor?.enabled ?? true);
  const [typed, setTyped] = useState(false);
  const [tried, setTried] = useState(false);

  const instanceList = instances.data ?? [];
  const instanceId = instancePick || busiestInstance(instanceList)?.id || '';
  const instance = instanceList.find((i) => i.id === instanceId) ?? null;
  const tables = useDbmTables(instanceId || undefined, database || null, !typed);
  const manual = typed || !!tables.error;
  const tableInfo = tables.data?.find((t) => t.schema === schema && t.table === table) ?? null;
  const columns: DbmColumn[] = tableInfo?.columns ?? [];
  const timeColumns = columns.filter((col) => isTimeType(col.type));
  const databases = useMemo(() => {
    const all = new Set([...(instance?.options.databases ?? []), ...(instance?.info?.databases ?? [])]);
    if (monitor?.database) all.add(monitor.database);
    return [...all].sort();
  }, [instance, monitor?.database]);

  const needsColumn = kind === 'freshness' || kind === 'null_rate';
  const pages = !!(serviceId || instance?.serviceId) && (kind !== 'schema' || alertOnChange);
  const windowed = (kind === 'volume' || kind === 'null_rate') && !!windowColumn;
  const errors = {
    instance: instanceId ? null : 'Pick a database instance',
    table: table.trim() ? null : 'Pick a table',
    column: !needsColumn || column.trim() ? null : kind === 'freshness' ? 'Pick the timestamp column that shows when rows arrive' : 'Pick the column to watch',
    rows: kind === 'volume' && minRows !== null && maxRows !== null && minRows > maxRows ? 'The minimum must not exceed the maximum' : null,
    window: windowed && !windowMinutes ? 'How far back to look' : null,
  };
  const valid = Object.values(errors).every((e) => !e);

  const retarget =
    !!monitor &&
    (kind !== monitor.kind ||
      (database || null) !== monitor.database ||
      schema.trim() !== monitor.schema ||
      table.trim() !== monitor.table ||
      (needsColumn ? column.trim() : null) !== (monitor.kind === 'freshness' || monitor.kind === 'null_rate' ? monitor.column : null));

  const config = (): DbmMonitorConfig => {
    const win = windowColumn ? { windowColumn, windowMinutes } : { windowColumn: null, windowMinutes: null };
    switch (kind) {
      case 'freshness':
        return { maxAgeMinutes: maxAgeMinutes ?? 60 };
      case 'volume':
        return { sensitivity: sensitivity ?? 3, minRows, maxRows, estimate: estimate && !windowColumn, ...win };
      case 'null_rate':
        return { maxNullPct: maxNullPct ?? 5, ...win };
      case 'schema':
        return { alertOnChange };
    }
  };

  const body = (): DbmMonitorInput => ({
    instanceId,
    name: name.trim(),
    database: database || null,
    schema: schema.trim() || 'public',
    table: table.trim(),
    kind,
    column: needsColumn ? column.trim() : null,
    config: config(),
    intervalSec,
    severity,
    serviceId: serviceId || null,
    channelIds,
    enabled,
  });

  const save = useAction(
    async () => {
      const input = body();
      let saved: DbmMonitor;
      if (monitor) {
        const patch: Partial<DbmMonitorInput> = { ...input };
        delete patch.instanceId;
        saved = await dbmApi.updateMonitor(monitor.id, patch);
      } else {
        saved = await dbmApi.createMonitor(input);
      }
      // Check right away so the monitor page opens with a real state instead of "No data".
      const run = saved.enabled ? await dbmApi.runMonitor(saved.id).catch(() => null) : null;
      return { monitor: run?.monitor ?? saved, run, created: !monitor };
    },
    {
      invalidate: [['dbm']],
      onSuccess: (r) => {
        onClose();
        const state = r.run?.result.state;
        const message = r.run?.result.message;
        const verb = r.created ? 'created' : 'saved';
        if (state === 'error') toast.error(`${r.monitor.name} ${verb}, but the first check failed: ${message ?? 'unknown error'}`);
        else if (state) toast.success(`${r.monitor.name} ${verb} · ${MONITOR_STATE[state].label}${message ? `: ${message}` : ''}`);
        else toast.success(`${r.monitor.name} ${verb}`);
        if (r.created) navigate(link(monitorPath(r.monitor.id)));
      },
    },
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (valid) save.mutate();
  };

  const pickInstance = (id: string) => {
    setInstancePick(id);
    setDatabase('');
    setTable('');
    setColumn('');
    setWindowColumn('');
  };
  const pickTable = (value: string) => {
    const next = tables.data?.find((t) => `${t.schema}.${t.table}` === value);
    setSchema(next?.schema ?? 'public');
    setTable(next?.table ?? '');
    const cols = next?.columns ?? [];
    const names = new Set(cols.map((col) => col.name));
    if (!names.has(column)) setColumn(kind === 'freshness' ? guessTimeColumn(cols) : '');
    if (!names.has(windowColumn)) setWindowColumn('');
  };
  const pickKind = (k: DbmMonitorKind) => {
    setKind(k);
    if (k === 'freshness' && columns.length && !timeColumns.some((col) => col.name === column)) setColumn(guessTimeColumn(columns));
  };

  const tableOptions = (tables.data ?? []).map((t) => ({
    value: `${t.schema}.${t.table}`,
    label: t.schema === 'public' ? t.table : `${t.schema}.${t.table}`,
    hint: `${countOf(t.rows, 'row')} · ${formatBytes(t.bytes)}`,
  }));
  const columnOptions = (list: DbmColumn[]) => list.map((col) => ({ value: col.name, label: `${col.name} · ${col.type}${col.nullable ? '' : ' · not null'}` }));
  const channelOptions = (channels.data ?? []).map((ch) => ({
    value: ch.id,
    label: ch.name,
    hint: `${providerLabel(providers.data, ch.type)}${ch.enabled ? '' : ' · disabled'}`,
    icon: <ProviderIcon type={ch.type} size="sm" />,
  }));

  const columnField = needsColumn && (
    <Field
      label={kind === 'freshness' ? 'Timestamp column' : 'Column'}
      required
      htmlFor="dbm-mon-column"
      error={tried ? errors.column : null}
      hint={kind === 'freshness' ? 'When each row arrived, e.g. created_at.' : 'Share of rows where this column is NULL.'}
    >
      {manual || !columns.length ? (
        <Input id="dbm-mon-column" mono value={column} maxLength={63} placeholder={kind === 'freshness' ? 'created_at' : 'email'} onChange={(e) => setColumn(e.target.value)} />
      ) : (
        <Select
          id="dbm-mon-column"
          value={column}
          onChange={(e) => setColumn(e.target.value)}
          placeholder="Pick a column"
          options={columnOptions(kind === 'freshness' ? (timeColumns.length ? timeColumns : columns) : [...columns].sort((a, b) => Number(b.nullable) - Number(a.nullable)))}
        />
      )}
    </Field>
  );

  const windowFields = (kind === 'volume' || kind === 'null_rate') && (
    <>
      <Field label="Only rows from" htmlFor="dbm-mon-window" hint={kind === 'volume' ? 'Counts recent rows, e.g. orders per hour.' : 'Ignore old rows that cannot change.'}>
        {manual || !columns.length ? (
          <Input id="dbm-mon-window" mono value={windowColumn} maxLength={63} placeholder="created_at (empty: whole table)" onChange={(e) => setWindowColumn(e.target.value)} />
        ) : (
          <Select id="dbm-mon-window" value={windowColumn} onChange={(e) => setWindowColumn(e.target.value)} placeholder="The whole table" options={columnOptions(timeColumns)} />
        )}
      </Field>
      {windowColumn ? (
        <Field label="In the last" htmlFor="dbm-mon-window-min" error={tried ? errors.window : null}>
          <NumberInput id="dbm-mon-window-min" value={windowMinutes} onChange={setWindowMinutes} min={1} max={525_600} suffix="min" />
        </Field>
      ) : (
        <div />
      )}
    </>
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Table2 />}
      title={monitor ? `Edit ${monitor.name}` : 'New data monitor'}
      description="Checks run against the table itself with the instance's monitoring role, so it needs SELECT on the table."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="dbm-monitor-form" loading={save.isPending} disabled={tried && !valid}>
            {monitor ? 'Save and check' : 'Create and check'}
          </Button>
        </>
      }
    >
      <form id="dbm-monitor-form" onSubmit={submit} noValidate className="space-y-5">
        <div role="radiogroup" aria-label="What to check" className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {KINDS.map((k) => (
            <button
              key={k.kind}
              type="button"
              role="radio"
              aria-checked={kind === k.kind}
              onClick={() => pickKind(k.kind)}
              className={clsx(
                'flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors [&>svg]:size-4',
                kind === k.kind
                  ? 'border-accent-500/60 bg-accent-500/[0.08] ring-1 ring-accent-500/30 [&>svg]:text-accent-300'
                  : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700 [&>svg]:text-zinc-500',
              )}
            >
              {k.icon}
              <span className="text-[13px] font-medium text-zinc-100">{DBM_MONITOR_LABELS[k.kind]}</span>
              <span className="text-xs leading-snug text-zinc-500">{k.description}</span>
            </button>
          ))}
        </div>

        <FormGrid cols={3}>
          <Field
            label="Instance"
            required
            htmlFor="dbm-mon-instance"
            error={tried ? errors.instance : null}
            hint={monitor ? 'To watch another instance, create a new monitor.' : undefined}
          >
            <Select
              id="dbm-mon-instance"
              value={instanceId}
              disabled={!!monitor}
              onChange={(e) => pickInstance(e.target.value)}
              placeholder={instanceList.length ? undefined : 'No instances yet'}
              options={instanceList.map((i) => ({ value: i.id, label: i.name }))}
            />
          </Field>
          <Field label="Database" htmlFor="dbm-mon-database">
            <Select
              id="dbm-mon-database"
              value={database}
              onChange={(e) => {
                setDatabase(e.target.value);
                setTable('');
                setColumn('');
                setWindowColumn('');
              }}
              placeholder={instance ? `${instance.database} (default)` : "The connection's database"}
              options={databases.filter((d) => d !== instance?.database || d === database).map((d) => ({ value: d, label: d }))}
            />
          </Field>
          <Field
            label="Table"
            required
            htmlFor="dbm-mon-table"
            error={tried ? errors.table : null}
            aside={
              !tables.error && (
                <button type="button" className="text-[11px] text-zinc-500 hover:text-zinc-300" onClick={() => setTyped((v) => !v)}>
                  {typed ? 'Pick from list' : 'Type it'}
                </button>
              )
            }
          >
            {manual ? (
              <div className="flex gap-1.5">
                <Input aria-label="Schema" mono value={schema} maxLength={63} placeholder="public" className="w-24 shrink-0" onChange={(e) => setSchema(e.target.value)} />
                <Input id="dbm-mon-table" mono value={table} maxLength={63} placeholder="orders" onChange={(e) => setTable(e.target.value)} />
              </div>
            ) : (
              <MultiSelect
                single
                options={tableOptions}
                value={table ? [`${schema}.${table}`] : []}
                onChange={(v) => pickTable(v[0] ?? '')}
                placeholder={tables.isLoading ? 'Loading tables…' : 'Pick a table'}
                emptyText="No tables found"
                disabled={!instanceId}
              />
            )}
          </Field>
        </FormGrid>
        {tables.error && (
          <p className="-mt-3 flex items-start gap-1.5 text-xs text-amber-300/90">
            <AlertTriangle className="mt-px size-3.5 shrink-0" />
            <span>Could not list tables ({errorMessage(tables.error)}). Type the schema and table instead.</span>
          </p>
        )}
        {retarget && (
          <p className="-mt-3 flex items-start gap-1.5 text-xs text-amber-300/90">
            <AlertTriangle className="mt-px size-3.5 shrink-0" />
            <span>Changing what is watched starts this monitor over: its history and learned range are cleared.</span>
          </p>
        )}

        <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 p-4">
          <div className="mb-3 text-[13px] font-semibold text-zinc-100">Alert when</div>
          {kind === 'freshness' && (
            <FormGrid cols={2}>
              {columnField}
              <Field label="The newest row is older than" htmlFor="dbm-mon-age">
                <NumberInput id="dbm-mon-age" value={maxAgeMinutes} onChange={setMaxAgeMinutes} min={1} max={525_600} suffix="min" />
              </Field>
            </FormGrid>
          )}
          {kind === 'volume' && (
            <div className="space-y-4">
              <FormGrid cols={3}>
                <Field label="Outside the learned band of" htmlFor="dbm-mon-sens" hint="Robust standard deviations; lower is stricter.">
                  <NumberInput id="dbm-mon-sens" value={sensitivity} onChange={setSensitivity} min={0.5} max={20} step={0.5} suffix="σ" />
                </Field>
                <Field label="Or fewer rows than" htmlFor="dbm-mon-min" error={tried ? errors.rows : null} hint="Checked from the first run.">
                  <NumberInput id="dbm-mon-min" value={minRows} onChange={setMinRows} min={0} placeholder="No minimum" suffix="rows" />
                </Field>
                <Field label="Or more rows than" htmlFor="dbm-mon-max">
                  <NumberInput id="dbm-mon-max" value={maxRows} onChange={setMaxRows} min={0} placeholder="No maximum" suffix="rows" />
                </Field>
              </FormGrid>
              <FormGrid cols={3}>{windowFields}</FormGrid>
              {!windowColumn && (
                <Toggle
                  checked={estimate}
                  onChange={setEstimate}
                  label="Use the planner's row estimate"
                  description="Reads pg_class.reltuples instead of count(*): instant on huge tables, refreshed by ANALYZE."
                />
              )}
            </div>
          )}
          {kind === 'null_rate' && (
            <FormGrid cols={2}>
              {columnField}
              <Field label="More rows are NULL than" htmlFor="dbm-mon-null">
                <NumberInput id="dbm-mon-null" value={maxNullPct} onChange={setMaxNullPct} min={0} max={100} step={0.5} suffix="%" />
              </Field>
              {windowFields}
            </FormGrid>
          )}
          {kind === 'schema' && (
            <div className="space-y-3">
              <p className="text-xs text-zinc-400">
                The first check records the columns; later checks compare against them and report added, dropped and retyped columns, then accept the new
                shape.
              </p>
              <Toggle
                checked={alertOnChange}
                onChange={setAlertOnChange}
                label="Page on change"
                description="Open an alert on the service. Off: only notify the channels below."
              />
            </div>
          )}
        </div>

        <FormGrid cols={3}>
          <Field label="Name" htmlFor="dbm-mon-name">
            <Input id="dbm-mon-name" value={name} maxLength={200} placeholder={defaultName(kind, schema.trim() || 'public', table.trim(), needsColumn ? column.trim() : '')} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Check" htmlFor="dbm-mon-interval">
            <Select
              id="dbm-mon-interval"
              value={String(intervalSec)}
              onChange={(e) => setIntervalSec(Number(e.target.value))}
              options={[
                ...INTERVALS.map((o) => ({ value: String(o.value), label: o.label })),
                ...(INTERVALS.some((o) => o.value === intervalSec) ? [] : [{ value: String(intervalSec), label: `Every ${pluralize(intervalSec, 'second')}` }]),
              ]}
            />
          </Field>
          <Field label="Severity" htmlFor="dbm-mon-severity">
            <Select id="dbm-mon-severity" value={severity} onChange={(e) => setSeverity(e.target.value as Severity)} options={[...SEVERITIES]} />
          </Field>
        </FormGrid>

        <FormGrid cols={2}>
          <Field label="Page" htmlFor="dbm-mon-service" hint="Alerts follow this service's escalation policy.">
            <Select
              id="dbm-mon-service"
              value={serviceId}
              onChange={(e) => setServiceId(e.target.value)}
              placeholder={instance?.serviceName ? `The instance's service (${instance.serviceName})` : "The instance's service (none set)"}
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
          <Field
            label="Notify"
            hint={
              <>
                Sent on alert and recovery.{' '}
                <Link to="/channels" className="text-accent-300 hover:text-accent-200" target="_blank">
                  Manage channels
                </Link>
              </>
            }
          >
            <MultiSelect options={channelOptions} value={channelIds} onChange={setChannelIds} placeholder="No channels" emptyText="No channels configured" />
          </Field>
        </FormGrid>
        {instance && !pages && !channelIds.length && (
          <p className="-mt-3 flex items-start gap-1.5 text-xs text-amber-300/90">
            <AlertTriangle className="mt-px size-3.5 shrink-0" />
            <span>
              {serviceId || instance.serviceId
                ? 'Schema changes only page with "Page on change" on. Turn it on or pick a channel, or nobody hears about them.'
                : 'Nobody hears about this monitor: pick a service to page or a channel to notify.'}
            </span>
          </p>
        )}

        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" description="Paused monitors keep their history." />
      </form>
    </Modal>
  );
}
