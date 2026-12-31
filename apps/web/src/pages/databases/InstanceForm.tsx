import { clsx } from 'clsx';
import { AlertTriangle, CheckCircle2, Database, Eye, EyeOff, PlugZap, XCircle } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { DBM_DEFAULT_OPTIONS, DBM_MAX_DATABASES, type DbmCheck, type DbmInstance, type DbmInstanceInput, type DbmInstanceOptions, type DbmTestResult } from '@shared/dbm';
import { CodeBlock } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, NumberInput, Select, TagInput, Toggle } from '../../components/form';
import { LocationField } from '../../components/location';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useAction, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { dbmApi } from './api';
import { formatMs, instancePath, useDbmLink } from './util';

const CONNECTION_RE = /^postgres(ql)?:\/\//i;

export function InstanceForm({ instance, open, onClose }: { instance?: DbmInstance | null; open: boolean; onClose: () => void }) {
  if (!open) return null;
  return <InstanceFormModal instance={instance ?? null} onClose={onClose} />;
}

function InstanceFormModal({ instance, onClose }: { instance: DbmInstance | null; onClose: () => void }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  const services = useServices();
  const [name, setName] = useState(instance?.name ?? '');
  const [connection, setConnection] = useState('');
  const [reveal, setReveal] = useState(false);
  const [env, setEnv] = useState(instance?.env ?? '');
  const [locationId, setLocationId] = useState(instance?.locationId ?? null);
  const [serviceId, setServiceId] = useState(instance?.serviceId ?? '');
  const [tags, setTags] = useState<Record<string, string>>(instance?.tags ?? {});
  const [enabled, setEnabled] = useState(instance?.enabled ?? true);
  const [options, setOptions] = useState<DbmInstanceOptions>({ ...DBM_DEFAULT_OPTIONS, ...instance?.options });
  const [tried, setTried] = useState(false);
  const [test, setTest] = useState<DbmTestResult | null>(null);
  const setOption = <K extends keyof DbmInstanceOptions>(key: K, value: DbmInstanceOptions[K]) => setOptions((o) => ({ ...o, [key]: value }));

  const errors = {
    name: name.trim() ? null : 'Give the database a name',
    connection: connection.trim()
      ? CONNECTION_RE.test(connection.trim())
        ? null
        : 'Use a postgres:// connection string'
      : instance
        ? null
        : 'Paste a connection string',
  };
  const valid = !errors.name && !errors.connection;

  const runTest = useAction(
    () => (connection.trim() ? dbmApi.testConnection({ connectionString: connection.trim(), name: name.trim() || undefined, locationId }) : dbmApi.testInstance(instance!.id, locationId)),
    { silent: true, onSuccess: (r) => setTest(r), onError: (e) => setTest({ ok: false, latencyMs: null, error: errorMessage(e), info: null, checks: [] }) },
  );

  const body = (): DbmInstanceInput => ({
    name: name.trim(),
    ...(connection.trim() ? { connectionString: connection.trim() } : {}),
    locationId,
    env: env.trim() || null,
    serviceId: serviceId || null,
    tags,
    enabled,
    options,
  });

  const save = useAction(
    async () => {
      if (instance) return { instance: await dbmApi.updateInstance(instance.id, body()), collectError: null, created: false };
      const created = await dbmApi.createInstance(body());
      // The first collection fills the pages right away instead of after the next scheduler tick.
      const first = created.enabled ? await dbmApi.collect(created.id).catch(() => null) : null;
      return { instance: first?.instance ?? created, collectError: first && !first.ok ? first.error : null, created: true };
    },
    {
      invalidate: [['dbm']],
      onSuccess: (r) => {
        onClose();
        if (!r.created) {
          toast.success('Database updated');
          return;
        }
        if (r.collectError) toast.error(`${r.instance.name} was added, but the first collection failed: ${r.collectError}`);
        else toast.success(`${r.instance.name} is connected`);
        navigate(link(instancePath(r.instance.id)));
      },
    },
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (valid) save.mutate();
  };

  const canTest = connection.trim() ? CONNECTION_RE.test(connection.trim()) : !!instance;
  const databases = instance?.info?.databases ?? [];

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Database />}
      title={instance ? `Edit ${instance.name}` : 'Add a PostgreSQL database'}
      description={
        instance
          ? 'Changes apply from the next collection.'
          : 'Opsvorn connects with a read-only monitoring role. Sessions are sampled every 10 seconds; queries and server metrics are collected every minute.'
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="dbm-instance-form" loading={save.isPending} disabled={tried && !valid}>
            {instance ? 'Save changes' : 'Add database'}
          </Button>
        </>
      }
    >
      <form id="dbm-instance-form" onSubmit={submit} noValidate className="space-y-5">
        <FormGrid cols={2}>
          <Field label="Name" required htmlFor="dbm-name" error={tried ? errors.name : null}>
            <Input id="dbm-name" value={name} maxLength={100} placeholder="orders-primary" onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Environment" htmlFor="dbm-env" hint="Optional, e.g. production or staging.">
            <Input id="dbm-env" value={env} maxLength={50} placeholder="production" onChange={(e) => setEnv(e.target.value)} />
          </Field>
        </FormGrid>

        <Field
          label="Connection string"
          required={!instance}
          htmlFor="dbm-connection"
          error={tried ? errors.connection : null}
          hint={
            <>
              {instance ? (
                <>
                  Stored encrypted for <span className="font-mono text-zinc-400">{instance.username ? `${instance.username}@` : ''}{instance.host}:{instance.port}/{instance.database}</span>. Leave blank to keep it.{' '}
                </>
              ) : (
                <>Stored encrypted and never shown again. </>
              )}
              Use a role with <span className="font-mono">pg_monitor</span>; the{' '}
              <Link to="/databases/setup" className="text-accent-300 hover:text-accent-200" target="_blank">
                setup guide
              </Link>{' '}
              has the SQL.
            </>
          }
        >
          <Input
            id="dbm-connection"
            mono
            autoComplete="off"
            spellCheck={false}
            type={reveal ? 'text' : 'password'}
            value={connection}
            placeholder={instance ? '•••••••• (unchanged)' : 'postgres://opsvorn:password@db.internal:5432/app?sslmode=require'}
            onChange={(e) => {
              setConnection(e.target.value);
              setTest(null);
            }}
            trailing={
              <button
                type="button"
                className="rounded p-0.5 text-zinc-500 hover:text-zinc-200"
                onClick={() => setReveal((v) => !v)}
                aria-label={reveal ? 'Hide connection string' : 'Show connection string'}
                title={reveal ? 'Hide' : 'Show'}
              >
                {reveal ? <EyeOff /> : <Eye />}
              </button>
            }
          />
        </Field>

        <LocationField
          value={locationId}
          onChange={(v) => {
            setLocationId(v);
            setTest(null);
          }}
        />

        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" icon={<PlugZap />} loading={runTest.isPending} disabled={!canTest} onClick={() => runTest.mutate()}>
            Test connection
          </Button>
          {!test && !runTest.isPending && (
            <span className="text-xs text-zinc-500">Checks the connection, permissions, pg_stat_statements and the settings Opsvorn relies on.</span>
          )}
        </div>
        {test && <TestResult result={test} />}

        <FormGrid cols={2}>
          <Field label="Service" htmlFor="dbm-service" hint="Data monitors on this database page this service's escalation policy unless they pick their own.">
            <Select
              id="dbm-service"
              value={serviceId}
              onChange={(e) => setServiceId(e.target.value)}
              placeholder="No service"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
          <Field label="Tags" hint="Shown on the instance and searchable.">
            <KeyValueEditor value={tags} onChange={setTags} keyPlaceholder="team" valuePlaceholder="checkout" addLabel="Add tag" />
          </Field>
        </FormGrid>

        <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 p-4">
          <div className="mb-3 text-[13px] font-semibold text-zinc-100">What to collect</div>
          <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
            <Toggle
              checked={options.collectStatements}
              onChange={(v) => setOption('collectStatements', v)}
              label="Query metrics"
              description="Calls, latency, rows and I/O per normalized query from pg_stat_statements, every minute."
            />
            <Toggle
              checked={options.collectSamples}
              onChange={(v) => setOption('collectSamples', v)}
              label="Session samples"
              description="Running queries, wait events and blocking from pg_stat_activity, every 10 seconds."
            />
            <Toggle
              checked={options.explainPlans}
              onChange={(v) => setOption('explainPlans', v)}
              label="Explain plans"
              description="EXPLAIN (never ANALYZE) on sampled queries to catch plan changes."
            />
            <Toggle
              checked={options.recommendations}
              onChange={(v) => setOption('recommendations', v)}
              label="Recommendations"
              description="Index, bloat, vacuum, cache and configuration advice every 5 minutes."
            />
          </div>
          <FormGrid cols={3} className="mt-4">
            <Field label="Databases" hint="Inspected for tables, indexes and plans. Empty means the connection's database.">
              <TagInput value={options.databases} onChange={(v) => setOption('databases', v)} placeholder="app, billing…" suggestions={databases} max={DBM_MAX_DATABASES} />
            </Field>
            <Field label="Long-running query after" htmlFor="dbm-long">
              <NumberInput id="dbm-long" value={options.longRunningSec} onChange={(v) => setOption('longRunningSec', v ?? DBM_DEFAULT_OPTIONS.longRunningSec)} min={1} max={86_400} suffix="sec" />
            </Field>
            <Field label="Idle in transaction after" htmlFor="dbm-idle">
              <NumberInput id="dbm-idle" value={options.idleInTransactionSec} onChange={(v) => setOption('idleInTransactionSec', v ?? DBM_DEFAULT_OPTIONS.idleInTransactionSec)} min={1} max={86_400} suffix="sec" />
            </Field>
          </FormGrid>
        </div>

        <Toggle checked={enabled} onChange={setEnabled} label="Collect from this database" description="Turn off to pause collection and data monitors without losing history." />
      </form>
    </Modal>
  );
}

export function TestResult({ result }: { result: DbmTestResult }) {
  const warnings = result.checks.filter((c) => !c.ok).length;
  return (
    <div className={clsx('rounded-lg border p-3', result.ok ? 'border-emerald-500/30 bg-emerald-500/[0.04]' : 'border-rose-500/30 bg-rose-500/[0.05]')}>
      <div className="flex items-start gap-2 text-[13px]">
        {result.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-rose-400" />}
        <div className="min-w-0">
          <div className={clsx('font-medium', result.ok ? 'text-emerald-200' : 'text-rose-200')}>
            {result.ok ? 'Connected' : 'Could not connect'}
            {result.ok && result.latencyMs !== null && <span className="font-normal text-zinc-400"> in {formatMs(result.latencyMs)}</span>}
            {result.info && (
              <span className="font-normal text-zinc-400">
                {' '}
                · PostgreSQL {result.info.version} · {result.info.isReplica ? 'replica' : 'primary'}
              </span>
            )}
          </div>
          {result.error && <div className="mt-1 text-xs break-words text-rose-200/80">{result.error}</div>}
          {result.ok && warnings > 0 && (
            <div className="mt-0.5 text-xs text-zinc-400">
              {warnings} thing{warnings === 1 ? '' : 's'} to fix for full coverage. You can add the database now and fix them later.
            </div>
          )}
        </div>
      </div>
      {result.checks.length > 0 && <ChecksList checks={result.checks} className="mt-3" />}
    </div>
  );
}

const CHECK_ICON = {
  ok: <CheckCircle2 className="size-4 text-emerald-400" />,
  warning: <AlertTriangle className="size-4 text-amber-400" />,
  error: <XCircle className="size-4 text-rose-400" />,
};

/** Setup checks, failing ones first, each with the fix. */
export function ChecksList({ checks, className }: { checks: DbmCheck[]; className?: string }) {
  const rank = { error: 0, warning: 1, ok: 2 } as const;
  const sorted = [...checks].sort((a, b) => rank[a.level] - rank[b.level]);
  return (
    <ul className={clsx('divide-y divide-zinc-800/70', className)}>
      {sorted.map((c) => (
        <li key={c.key} className="flex gap-2.5 py-2 first:pt-0 last:pb-0">
          <span className="mt-0.5 shrink-0">{CHECK_ICON[c.level]}</span>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] text-zinc-200">{c.label}</div>
            <div className="text-xs break-words text-zinc-500">{c.detail}</div>
            {c.fix && !c.ok && <CodeBlock code={c.fix} wrap className="mt-2 [&_pre]:break-normal [&_pre]:wrap-break-word" />}
          </div>
        </li>
      ))}
    </ul>
  );
}
