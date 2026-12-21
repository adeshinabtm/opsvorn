import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Database, FileCheck2, Play, Plus, TriangleAlert, Zap } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { CodeBlock, EmptyState, ErrorState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Select } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatMs } from '../../lib/format';
import { CheckDetailsView } from '../monitors/parts';
import { pluginsApi } from './api';
import { fromFormValues, SchemaFields, toFormValues, validateFields } from './fields';
import { Callout } from './parts';
import type { CheckTestOutcome, DatasourceResult, FieldInfo, PluginActionInfo, PluginDetail } from './types';

type Values = Record<string, unknown>;

/** Form values for a schema: the schema defaults are filled in by the server, so start empty. */
function useFormState(fields: FieldInfo[], initial: Values = {}) {
  return useState<Values>(() => toFormValues(fields, initial));
}

/** A JSON object from a URL parameter (anything else is ignored). */
function jsonParam(raw: string | null): Values {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Values) : {};
  } catch {
    return {};
  }
}

function Picker<T extends { id: string; name: string }>({ label, items, value, onChange }: { label: string; items: T[]; value: string; onChange: (id: string) => void }) {
  if (items.length < 2) return null;
  return (
    <Field label={label}>
      <Select value={value} onChange={(e) => onChange(e.target.value)} options={items.map((i) => ({ value: i.id, label: i.name }))} className="sm:w-72" />
    </Field>
  );
}

// ---------------------------------------------------------------- data sources

/** ?ds=<data source>&query=<JSON> opens a data source with a query filled in (and is updated on every run, so the URL can be shared). */
export function DataTab({ p }: { p: PluginDetail }) {
  const [params, setParams] = useSearchParams();
  const ds = p.datasources.find((d) => d.id === params.get('ds')) ?? p.datasources[0];
  if (!ds) return null;
  const select = (id: string, query?: Values) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('ds', id);
        if (query) next.set('query', JSON.stringify(query));
        else next.delete('query');
        return next;
      },
      { replace: true },
    );
  return (
    <div className="flex flex-col gap-4">
      <Picker label="Data source" items={p.datasources} value={ds.id} onChange={(id) => select(id)} />
      <DatasourceExplorer key={ds.id} p={p} ds={ds} initial={jsonParam(params.get('query'))} onRun={(query) => select(ds.id, query)} />
    </div>
  );
}

function DatasourceExplorer({ p, ds, initial, onRun }: { p: PluginDetail; ds: PluginDetail['datasources'][number]; initial: Values; onRun: (query: Values) => void }) {
  const range = useTimeRange('1h');
  const [values, setValues] = useFormState(ds.fields, initial);
  const [submitted, setSubmitted] = useState<Values | null>(() => {
    const start = toFormValues(ds.fields, initial);
    return validateFields(ds.fields, start) ? null : fromFormValues(ds.fields, start);
  });
  const [formError, setFormError] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['plugin', p.id, 'datasource', ds.id, submitted, range.from, range.to],
    queryFn: () => pluginsApi.query(p.id, ds.id, { query: submitted ?? {}, from: range.from, to: range.to, maxDataPoints: 300 }),
    enabled: submitted !== null && p.enabled,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const run = () => {
    const missing = validateFields(ds.fields, values);
    setFormError(missing);
    if (missing) return;
    const query = fromFormValues(ds.fields, values);
    if (JSON.stringify(query) === JSON.stringify(submitted)) void q.refetch();
    else setSubmitted(query);
    onRun(query);
  };
  const example = JSON.stringify({ query: fromFormValues(ds.fields, values), from: new Date(range.from).toISOString(), to: new Date(range.to).toISOString() }, null, 2);
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <SectionCard
        title={ds.name}
        icon={<Database />}
        description={ds.description || `Returns a ${ds.returns}.`}
        actions={<Badge tone="violet">{ds.returns}</Badge>}
        className="xl:col-span-1"
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <SchemaFields fields={ds.fields} value={values} onChange={setValues} empty="This data source takes no query settings." />
          {formError && <Callout tone="error">{formError}</Callout>}
          <Button type="submit" icon={<Play />} loading={q.isFetching} disabled={!p.enabled} data-testid="plugin-query-run" className="self-start">
            Run query
          </Button>
        </form>
        <p className="mt-4 text-[11px] text-zinc-500">The same query over the API:</p>
        <CodeBlock className="mt-1.5" wrap code={`POST /api/v1/plugins/${p.id}/datasources/${ds.id}/query\n${example}`} />
      </SectionCard>
      <SectionCard
        title="Result"
        className="xl:col-span-2"
        actions={
          <>
            {q.data && <span className="tabular text-[11px] text-zinc-500">{formatMs(q.data.tookMs)}</span>}
            <TimeRangePicker value={range} />
          </>
        }
      >
        {!p.enabled ? (
          <EmptyState compact icon={<Database />} title="The plugin is disabled" description="Enable it to run its data sources." />
        ) : submitted === null ? (
          <EmptyState compact icon={<Play />} title="Fill in the query" description="Required settings are missing. Fill them in and run the query." />
        ) : q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : !q.data ? (
          <div className="flex h-48 items-center justify-center">
            <Spinner />
          </div>
        ) : (
          <ResultView result={q.data.result} from={range.from} to={range.to} />
        )}
      </SectionCard>
    </div>
  );
}

export function ResultView({ result, from, to }: { result: DatasourceResult; from?: number; to?: number }) {
  if (result.kind === 'series') {
    const series = result.series.map((s, i) => {
      const tags = Object.entries(s.tags)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      return { key: `${i}`, label: tags ? `${s.name} {${tags}}` : s.name, points: s.points };
    });
    return <TimeseriesChart series={series} from={from} to={to} height={260} legend="always" emptyLabel="The data source returned no points" />;
  }
  if (!result.rows.length) return <EmptyState compact icon={<Database />} title="No rows" description="The data source returned an empty table." />;
  return (
    <div className="max-h-[480px] overflow-auto" data-testid="plugin-query-table">
      <Table>
        <THead>
          {result.columns.map((c) => (
            <TH key={c.name} className={c.type === 'number' ? 'text-right' : undefined}>
              {c.name}
            </TH>
          ))}
        </THead>
        <tbody>
          {result.rows.map((row, i) => (
            <TR key={i}>
              {row.map((cell, j) => {
                const type = result.columns[j]?.type;
                return (
                  <TD key={j} className={type === 'number' ? 'tabular text-right' : 'max-w-md truncate'} title={cell === null ? undefined : String(cell)}>
                    {cell === null ? <span className="text-zinc-600">—</span> : type === 'time' ? formatDateTime(cell as string | number) : String(cell)}
                  </TD>
                );
              })}
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

// ---------------------------------------------------------------- check types

export function ChecksTab({ p }: { p: PluginDetail }) {
  const [id, setId] = useState(p.checks[0]?.id ?? '');
  const check = p.checks.find((c) => c.id === id) ?? p.checks[0];
  if (!check) return null;
  return (
    <div className="flex flex-col gap-4">
      <Picker label="Check type" items={p.checks} value={check.id} onChange={setId} />
      <CheckTester key={check.id} p={p} check={check} />
    </div>
  );
}

function CheckTester({ p, check }: { p: PluginDetail; check: PluginDetail['checks'][number] }) {
  const [values, setValues] = useFormState(check.fields);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<CheckTestOutcome | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const run = async () => {
    const missing = validateFields(check.fields, values);
    setFormError(missing);
    if (missing) return;
    setBusy(true);
    try {
      setOutcome(await pluginsApi.testCheck(p.id, check.id, fromFormValues(check.fields, values)));
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <SectionCard
        title={check.name}
        icon={<FileCheck2 />}
        description={check.description}
        actions={
          p.enabled && (
            <ButtonLink to={`/monitors/new?type=plugin&plugin=${encodeURIComponent(p.id)}&check=${encodeURIComponent(check.id)}`} size="sm" icon={<Plus />}>
              Create monitor
            </ButtonLink>
          )
        }
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <SchemaFields fields={check.fields} value={values} onChange={setValues} empty="This check type needs no settings." />
          {formError && <Callout tone="error">{formError}</Callout>}
          <div className="flex items-center gap-3">
            <Button type="submit" icon={<Play />} loading={busy} disabled={!p.enabled} data-testid="plugin-check-test">
              Run once
            </Button>
            <span className="text-[11px] text-zinc-500">Times out after {formatMs(check.timeoutMs)}. Nothing is saved.</span>
          </div>
        </form>
      </SectionCard>
      <SectionCard title="Result" icon={<Play />}>
        {outcome ? (
          <div data-testid="plugin-check-result">
            <CheckDetailsView status={outcome.status} latencyMs={outcome.latencyMs} message={outcome.message} details={outcome.details} screenshot={outcome.screenshot} />
          </div>
        ) : (
          <EmptyState compact icon={<FileCheck2 />} title="Run the check" description="Test the settings against the real target before you create a monitor." />
        )}
      </SectionCard>
    </div>
  );
}

// ---------------------------------------------------------------- actions

export function ActionsTab({ p }: { p: PluginDetail }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-zinc-500">
        Actions are workflow steps. Add them to a workflow by their step type, or run one here with test input. Every run is in the audit log.
      </p>
      {p.actions.map((a) => (
        <ActionRunner key={a.id} p={p} action={a} />
      ))}
    </div>
  );
}

function ActionRunner({ p, action }: { p: PluginDetail; action: PluginActionInfo }) {
  const [values, setValues] = useFormState(action.fields);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ output: Record<string, unknown>; tookMs: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    const missing = validateFields(action.fields, values);
    setError(missing);
    if (missing) return;
    if (
      action.dangerous &&
      !(await confirmDialog({
        title: `Run ${action.name}?`,
        message: `${p.name} marks this action as dangerous: it changes something outside Opsvorn. ${action.description}`,
        confirmLabel: 'Run action',
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setResult(null);
    try {
      setResult(await pluginsApi.runAction(p.id, action.id, fromFormValues(action.fields, values)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SectionCard
      title={
        <span className="flex items-center gap-2">
          {action.name}
          {action.dangerous && (
            <Badge tone="rose" icon={<TriangleAlert />}>
              Dangerous
            </Badge>
          )}
        </span>
      }
      icon={<Zap />}
      description={action.description}
      actions={<code className="rounded bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">{action.type}</code>}
    >
      <div className="grid gap-4 lg:grid-cols-2">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <SchemaFields fields={action.fields} value={values} onChange={setValues} empty="This action takes no input." />
          {error && <Callout tone="error">{error}</Callout>}
          <Button type="submit" variant={action.dangerous ? 'danger' : 'secondary'} icon={<Play />} loading={busy} disabled={!p.enabled} className="self-start" data-testid="plugin-action-run">
            Run action
          </Button>
        </form>
        <div className="flex flex-col gap-2">
          {action.output.length > 0 && (
            <p className="text-[11px] text-zinc-500">
              Outputs for later steps: <span className="font-mono text-zinc-400">{action.output.join(', ')}</span>
            </p>
          )}
          {result ? (
            <CodeBlock label={`Output · ${formatMs(result.tookMs)}`} code={JSON.stringify(result.output, null, 2)} wrap />
          ) : (
            <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-zinc-800 p-6 text-xs text-zinc-600">The output appears here.</div>
          )}
        </div>
      </div>
    </SectionCard>
  );
}
