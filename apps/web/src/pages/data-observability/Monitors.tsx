import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Database, Plus, Radar, RefreshCw, Sparkles, Trash2, Workflow } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  COLUMN_METRICS,
  COMPARATORS,
  DATA_MONITOR_TYPE_INFO,
  DATA_MONITOR_TYPES,
  datasetShortName,
  type ColumnMetricName,
  type DataIssue,
  type DataMonitor,
  type DataMonitorConfig,
  type DataMonitorInput,
  type DataMonitorPreview,
  type DataMonitorTemplate,
  type DataMonitorType,
} from '@shared/dataobs';
import { EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, FormSection, Input, MultiSelect, NumberInput, SearchInput, SegmentedControl, Select, Toggle, type MultiOption } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle, useServices } from '../../lib/hooks';
import { DATA_KEY, dataApi, useDataJobs, useDataMonitor, useDataMonitors, useDataset, useDatasets, useMonitorTemplates } from './api';
import { IssueTable } from './Issues';
import { MonitorStateBadge, NotifyFields, NotifySummary } from './parts';
import { DataNav, DataSeverityBadge, integrationLabel, IntegrationIcon, PlatformIcon, useParam } from './util';


const METRIC_LABEL: Record<ColumnMetricName, string> = {
  null_rate: 'Null rate (%)',
  null_count: 'Null count',
  distinct_count: 'Distinct values',
  uniqueness: 'Uniqueness (%)',
  min: 'Minimum',
  max: 'Maximum',
};

const RECOMMENDED = ['job-failed', 'job-late', 'freshness', 'schema-breaking', 'dbt-tests'];

type StateFilter = '' | 'alert' | 'ok' | 'no_data' | 'paused';

function matchesState(m: DataMonitor, s: StateFilter): boolean {
  if (!s) return true;
  if (s === 'paused') return !m.enabled;
  return m.enabled && m.state === s;
}

export default function Monitors() {
  useDocumentTitle('Data monitors');
  const canEdit = useCan('responder');
  const [q, setQ] = useParam('q');
  const [stateRaw, setState] = useParam('state');
  const [type, setType] = useParam('type');
  const [newParam, setNew] = useParam('new');
  const [entity, setEntity] = useParam('entity');
  const [edit, setEdit] = useParam('edit');
  const [picking, setPicking] = useState(false);
  const [recommend, setRecommend] = useState(false);
  const monitors = useDataMonitors();
  const templates = useMonitorTemplates();
  const state = stateRaw as StateFilter;
  const qd = useDebounced(q, 200).trim().toLowerCase();
  const all = monitors.data?.monitors ?? [];
  const count = (s: StateFilter) => all.filter((m) => matchesState(m, s)).length;
  const list = all.filter(
    (m) => (!type || m.type === type) && matchesState(m, state) && (!qd || m.name.toLowerCase().includes(qd) || m.target.pattern.toLowerCase().includes(qd)),
  );
  const names = useEntityNames(all.some((m) => m.target.ids.length > 0));
  const closeEditor = () => {
    setNew(null);
    setEntity(null);
    setEdit(null);
  };
  const template = templates.data?.templates.find((t) => t.id === newParam);
  const creating = Boolean(newParam) && (newParam === 'custom' || Boolean(templates.data));
  return (
    <>
      <PageHeader
        icon={<Radar />}
        title="Data monitors"
        description="Page the right team when pipelines fail or run late, and when data goes stale, shrinks, changes shape or fails its tests."
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setPicking(true)}>
              New monitor
            </Button>
          )
        }
      />
      <DataNav />
      <QueryState query={monitors}>
        {() =>
          all.length === 0 ? (
            <Card className="p-6">
              <EmptyState
                compact
                icon={<Radar />}
                title="No data monitors yet"
                description="Start from a template; each one can watch every job or dataset, a glob of names, or a hand-picked list."
                action={
                  canEdit && (
                    <Button variant="primary" icon={<Sparkles />} onClick={() => setRecommend(true)}>
                      Add the recommended set
                    </Button>
                  )
                }
              />
              {canEdit && templates.data && (
                <div className="mx-auto mt-6 max-w-3xl">
                  <TemplateGrid templates={templates.data.templates} onPick={(id) => setNew(id)} />
                </div>
              )}
            </Card>
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <SegmentedControl<StateFilter>
                  size="sm"
                  value={state}
                  onChange={(v) => setState(v)}
                  options={[
                    { value: '', label: 'All', count: count('') },
                    { value: 'alert', label: 'Alerting', count: count('alert') },
                    { value: 'ok', label: 'OK', count: count('ok') },
                    { value: 'no_data', label: 'No data', count: count('no_data') },
                    { value: 'paused', label: 'Paused', count: count('paused') },
                  ]}
                />
                <Select
                  inputSize="sm"
                  value={type}
                  onChange={(e) => setType(e.target.value)}
                  placeholder="All types"
                  options={DATA_MONITOR_TYPES.map((t) => ({ value: t, label: DATA_MONITOR_TYPE_INFO[t].label }))}
                  className="w-44"
                />
                <SearchInput value={q} onChange={setQ} placeholder="Search monitors…" className="sm:w-64" />
              </div>
              <Card className="overflow-hidden">
                {list.length ? (
                  <Table>
                    <THead>
                      <TH>Monitor</TH>
                      <TH>Status</TH>
                      <TH>Severity</TH>
                      <TH priority={3}>Notifies</TH>
                      <TH>Last triggered</TH>
                      <TH className="text-right">Open issues</TH>
                      {canEdit && <TH className="w-px" />}
                    </THead>
                    <tbody>
                      {list.map((m) => (
                        <TR key={m.id} onClick={() => setEdit(m.id)}>
                          <TD className="max-w-[330px]">
                            <div className="flex items-center gap-2.5">
                              <KindIcon kind={m.target.kind} />
                              <div className="min-w-0">
                                <div className="truncate text-[13px] font-medium text-zinc-100">{m.name}</div>
                                <div className="truncate text-xs text-zinc-500">
                                  {DATA_MONITOR_TYPE_INFO[m.type].label} · {targetSummary(m, names)}
                                </div>
                              </div>
                            </div>
                          </TD>
                          <TD className="max-w-[220px]">
                            <div className="flex flex-col items-start gap-1">
                              <MonitorStateBadge state={m.state} enabled={m.enabled} />
                              {m.enabled && m.stateReason && (
                                <span className="max-w-full truncate text-[11px] text-zinc-500" title={m.stateReason}>
                                  {m.stateReason}
                                </span>
                              )}
                            </div>
                          </TD>
                          <TD>
                            <DataSeverityBadge severity={m.severity} />
                          </TD>
                          <TD priority={3}>
                            <NotifySummary serviceId={m.serviceId} serviceName={m.serviceName} channelIds={m.channelIds} />
                          </TD>
                          <TD className="text-xs whitespace-nowrap text-zinc-400">
                            <RelativeTime value={m.lastTriggeredAt} fallback="never" />
                          </TD>
                          <TD className="text-right">{m.openIssues ? <Badge tone="rose">{m.openIssues}</Badge> : <span className="text-xs text-zinc-600">0</span>}</TD>
                          {canEdit && (
                            <TD onClick={(e) => e.stopPropagation()}>
                              <RowActions monitor={m} />
                            </TD>
                          )}
                        </TR>
                      ))}
                    </tbody>
                  </Table>
                ) : (
                  <EmptyState icon={<Radar />} title="No monitors match" description="Try another status, type or search." />
                )}
              </Card>
            </>
          )
        }
      </QueryState>
      <Modal open={picking} onClose={() => setPicking(false)} title="New data monitor" description="Pick a starting point; everything can be changed on the next step." size="xl" icon={<Radar />}>
        {templates.data ? (
          <TemplateGrid
            templates={templates.data.templates}
            onPick={(id) => {
              setPicking(false);
              setNew(id);
            }}
          />
        ) : (
          <Spinner />
        )}
      </Modal>
      {recommend && templates.data && <RecommendedModal templates={templates.data.templates} onClose={() => setRecommend(false)} />}
      {edit ? (
        <EditMonitor key={edit} id={edit} onClose={closeEditor} />
      ) : creating ? (
        <MonitorEditor key={`${newParam}:${entity}`} mode="create" initial={fromTemplate(template, entity)} onClose={closeEditor} />
      ) : null}
    </>
  );
}

function KindIcon({ kind }: { kind: 'job' | 'dataset' }) {
  return (
    <span className="rounded-md bg-zinc-800/80 p-1.5 text-zinc-400">{kind === 'job' ? <Workflow className="size-3.5" /> : <Database className="size-3.5" />}</span>
  );
}

/** Names of jobs and datasets, for describing monitors that target specific entities. */
function useEntityNames(enabled: boolean): Map<string, string> {
  const jobs = useDataJobs({ limit: enabled ? 500 : 1, sort: 'name' });
  const datasets = useDatasets({ limit: enabled ? 500 : 1, sort: 'name' });
  return useMemo(() => {
    const m = new Map<string, string>();
    for (const j of jobs.data?.jobs ?? []) m.set(j.id, j.name);
    for (const d of datasets.data?.datasets ?? []) m.set(d.id, datasetShortName(d.name));
    return m;
  }, [jobs.data, datasets.data]);
}

function targetSummary(m: Pick<DataMonitor, 'target'>, names: Map<string, string>): string {
  const t = m.target;
  const what = t.kind === 'job' ? (t.topLevelOnly ? 'pipelines' : 'jobs and tasks') : 'datasets';
  const scope = t.integration ? `${integrationLabel(t.integration)} ` : '';
  let s: string;
  if (t.ids.length === 1) s = names.get(t.ids[0]!) ?? `1 ${t.kind}`;
  else if (t.ids.length > 1) s = `${t.ids.length} ${t.kind === 'job' ? 'jobs' : 'datasets'}`;
  else s = `all ${scope}${what}`;
  return t.pattern ? `${s} matching ${t.pattern}` : s;
}

function RowActions({ monitor: m }: { monitor: DataMonitor }) {
  const toggle = useAction((enabled: boolean) => dataApi.setMonitorEnabled(m.id, enabled), {
    invalidate: [DATA_KEY],
    success: (_, enabled) => (enabled ? `${m.name} resumed` : `${m.name} paused`),
  });
  const evaluate = useAction(() => dataApi.evaluateMonitor(m.id), {
    invalidate: [DATA_KEY],
    success: (r) => `Evaluated: ${r.opened} opened, ${r.resolved} resolved`,
  });
  const remove = useAction(() => dataApi.deleteMonitor(m.id), { invalidate: [DATA_KEY], success: 'Monitor deleted' });
  return (
    <div className="flex items-center justify-end gap-1">
      <Toggle size="sm" checked={toggle.isPending ? Boolean(toggle.variables) : m.enabled} onChange={(v) => toggle.mutate(v)} disabled={toggle.isPending} />
      <IconButton label="Evaluate now" size="sm" onClick={() => evaluate.mutate()} disabled={evaluate.isPending || !m.enabled}>
        <RefreshCw className={clsx('size-3.5', evaluate.isPending && 'animate-spin')} />
      </IconButton>
      <IconButton
        label="Delete"
        size="sm"
        onClick={async () => {
          if (await confirmDialog({ title: `Delete ${m.name}?`, message: 'Open issues from this monitor are resolved and its alerts closed.', confirmLabel: 'Delete', danger: true })) {
            remove.mutate();
          }
        }}
      >
        <Trash2 className="size-3.5" />
      </IconButton>
    </div>
  );
}

function TemplateGrid({ templates, onPick }: { templates: DataMonitorTemplate[]; onPick: (id: string) => void }) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {templates.map((t) => (
        <button
          key={t.id}
          type="button"
          onClick={() => onPick(t.id)}
          className="group flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-accent-500/40 hover:bg-zinc-800/40"
        >
          <KindIcon kind={t.target.kind} />
          <span className="min-w-0">
            <span className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
              {t.name}
              {RECOMMENDED.includes(t.id) && (
                <Badge tone="accent" className="text-[10px]">
                  recommended
                </Badge>
              )}
            </span>
            <span className="mt-0.5 block text-xs leading-relaxed text-zinc-500">{t.description}</span>
          </span>
        </button>
      ))}
      <button
        type="button"
        onClick={() => onPick('custom')}
        className="flex cursor-pointer items-start gap-3 rounded-lg border border-dashed border-zinc-700 p-3 text-left transition-colors hover:border-accent-500/40 hover:bg-zinc-800/40"
      >
        <span className="rounded-md bg-zinc-800/80 p-1.5 text-zinc-400">
          <Plus className="size-3.5" />
        </span>
        <span>
          <span className="block text-[13px] font-medium text-zinc-100">Custom monitor</span>
          <span className="mt-0.5 block text-xs text-zinc-500">Any type, target and condition, from scratch.</span>
        </span>
      </button>
    </div>
  );
}

function RecommendedModal({ templates, onClose }: { templates: DataMonitorTemplate[]; onClose: () => void }) {
  const services = useServices();
  const [serviceId, setServiceId] = useState('');
  const picked = templates.filter((t) => RECOMMENDED.includes(t.id));
  const create = useAction(
    async () => {
      for (const t of picked) await dataApi.createMonitor({ ...fromTemplate(t, ''), name: t.name, serviceId: serviceId || null });
    },
    { invalidate: [DATA_KEY], success: `Created ${pluralize(picked.length, 'monitor')}`, onSuccess: onClose },
  );
  return (
    <Modal
      open
      onClose={onClose}
      title="Add the recommended monitors"
      description="Covers every pipeline and dataset; tune or delete any of them later."
      icon={<Sparkles />}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()}>
            Create {pluralize(picked.length, 'monitor')}
          </Button>
        </>
      }
    >
      <ul className="mb-4 space-y-2">
        {picked.map((t) => (
          <li key={t.id} className="flex items-start gap-2.5 text-xs">
            <KindIcon kind={t.target.kind} />
            <span>
              <span className="block text-[13px] text-zinc-100">{t.name}</span>
              <span className="text-zinc-500">{t.description}</span>
            </span>
          </li>
        ))}
      </ul>
      <Field label="Page this service" hint="Its escalation policy pages the on-call. Without a service, issues are only recorded and shown here.">
        <Select
          value={serviceId}
          onChange={(e) => setServiceId(e.target.value)}
          placeholder="Don't page"
          options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
        />
      </Field>
    </Modal>
  );
}

// ------------------------------------------------------------------------------------------ editor

function fromTemplate(t: DataMonitorTemplate | undefined, entity: string): DataMonitorInput {
  const target = t ? { ...t.target } : { kind: 'job' as const, ids: [], pattern: '', topLevelOnly: true };
  // A hand-picked task would never match a "top-level only" target.
  if (entity) {
    target.ids = [entity];
    delete target.topLevelOnly;
  }
  return {
    name: '',
    type: t?.type ?? 'job_failed',
    target,
    config: { ...(t?.config ?? { consecutive: 1 }) },
    severity: t?.severity ?? 'high',
    serviceId: null,
    channelIds: [],
    enabled: true,
    template: t?.id ?? null,
  };
}

function toInput(m: DataMonitor): DataMonitorInput {
  return {
    name: m.name,
    type: m.type,
    target: m.target,
    config: m.config,
    severity: m.severity,
    serviceId: m.serviceId,
    channelIds: m.channelIds,
    enabled: m.enabled,
    template: m.template,
  };
}

/** Drops empty optional values so the server applies its defaults. */
function cleanInput(f: DataMonitorInput): DataMonitorInput {
  const config = Object.fromEntries(Object.entries(f.config).filter(([, v]) => v !== undefined && v !== null && v !== '')) as DataMonitorConfig;
  const target = { ...f.target, pattern: f.target.pattern.trim() };
  if (target.kind !== 'job' || !target.integration) delete target.integration;
  if (target.kind !== 'job') delete target.topLevelOnly;
  return { ...f, name: f.name.trim(), config, target };
}

function EditMonitor({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useDataMonitor(id);
  if (q.isError) {
    return (
      <Modal open onClose={onClose} title="Monitor not found" icon={<Radar />}>
        <p className="text-sm text-zinc-400">{errorMessage(q.error)}</p>
      </Modal>
    );
  }
  if (!q.data) return null;
  return <MonitorEditor mode="edit" id={id} initial={toInput(q.data.monitor)} current={q.data.monitor} issues={q.data.issues} onClose={onClose} />;
}

function MonitorEditor({
  mode,
  id,
  initial,
  current,
  issues,
  onClose,
}: {
  mode: 'create' | 'edit';
  id?: string;
  initial: DataMonitorInput;
  current?: DataMonitor;
  issues?: DataIssue[];
  onClose: () => void;
}) {
  const canEdit = useCan('responder');
  const [form, setForm] = useState<DataMonitorInput>(initial);
  const kind = DATA_MONITOR_TYPE_INFO[form.type].kind;
  const templates = useMonitorTemplates().data?.templates ?? [];
  const template = templates.find((t) => t.id === form.template);
  const jobs = useDataJobs({ limit: 500, sort: 'name' });
  const datasets = useDatasets({ limit: 500, sort: 'name' });
  const single = kind === 'dataset' && form.target.ids.length === 1 ? form.target.ids[0]! : '';
  const singleDataset = useDataset(single);

  const integrations = jobs.data?.integrations ?? [];
  const entityOptions: MultiOption[] =
    kind === 'job'
      ? (jobs.data?.jobs ?? []).map((j) => ({
          value: j.id,
          label: j.name,
          hint: `${integrationLabel(j.integration)} ${j.parentJobId ? 'task' : j.jobType ? j.jobType.toLowerCase() : 'job'}`,
          icon: <IntegrationIcon integration={j.integration} />,
        }))
      : (datasets.data?.datasets ?? []).map((d) => ({ value: d.id, label: d.name, hint: d.namespace, icon: <PlatformIcon platform={d.platform} /> }));
  for (const eid of form.target.ids) {
    if (!entityOptions.some((o) => o.value === eid)) entityOptions.push({ value: eid, label: `${kind} ${eid.slice(0, 8)}` });
  }

  const set = (patch: Partial<DataMonitorInput>) => setForm((f) => ({ ...f, ...patch }));
  const setTarget = (patch: Partial<DataMonitorInput['target']>) => setForm((f) => ({ ...f, target: { ...f.target, ...patch } }));
  const setConfig = (patch: Partial<DataMonitorConfig>) => setForm((f) => ({ ...f, config: { ...f.config, ...patch } }));
  const pickType = (type: DataMonitorType) =>
    setForm((f) => {
      const nextKind = DATA_MONITOR_TYPE_INFO[type].kind;
      const tpl = templates.find((t) => t.type === type);
      return {
        ...f,
        type,
        template: f.template && tpl && f.type === type ? f.template : null,
        config: { ...(tpl?.config ?? {}) },
        target: nextKind === f.target.kind ? f.target : { kind: nextKind, ids: [], pattern: '', ...(nextKind === 'job' ? { topLevelOnly: true } : {}) },
      };
    });

  const suggested = suggestName(form, template, entityOptions);
  const body = cleanInput({ ...form, name: form.name.trim() || suggested });
  const bodyJson = JSON.stringify(body);
  const previewJson = useDebounced(bodyJson, 450);
  const preview = useQuery({
    queryKey: [DATA_KEY, 'monitor-preview', previewJson],
    queryFn: () => dataApi.previewMonitor(JSON.parse(previewJson) as DataMonitorInput),
    retry: false,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const save = useAction(() => (mode === 'edit' ? dataApi.updateMonitor(id!, body) : dataApi.createMonitor(body)), {
    invalidate: [DATA_KEY],
    success: mode === 'edit' ? 'Monitor saved' : 'Monitor created',
    onSuccess: onClose,
  });
  const evaluate = useAction(() => dataApi.evaluateMonitor(id!), {
    invalidate: [DATA_KEY],
    success: (r) => `Evaluated: ${r.opened} opened, ${r.resolved} resolved`,
  });

  const metricPct = form.config.metric === 'null_rate' || form.config.metric === 'uniqueness' || !form.config.metric;
  return (
    <Modal
      open
      onClose={onClose}
      size="full"
      icon={<Radar />}
      title={mode === 'edit' ? current?.name : template ? `New monitor: ${template.name}` : 'New data monitor'}
      description={DATA_MONITOR_TYPE_INFO[form.type].description}
      footer={
        <>
          {mode === 'edit' && canEdit && (
            <Button icon={<RefreshCw />} loading={evaluate.isPending} onClick={() => evaluate.mutate()} disabled={!current?.enabled} className="mr-auto">
              Evaluate now
            </Button>
          )}
          <Button onClick={onClose}>{canEdit ? 'Cancel' : 'Close'}</Button>
          {canEdit && (
            <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
              {mode === 'edit' ? 'Save monitor' : 'Create monitor'}
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0">
          {current && (
            <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">
              <MonitorStateBadge state={current.state} enabled={current.enabled} />
              {current.stateReason && <span className="min-w-0 flex-1 truncate text-zinc-300">{current.stateReason}</span>}
              <span>
                Evaluated <RelativeTime value={current.lastEvaluatedAt} fallback="never" />
              </span>
            </div>
          )}
          <FormSection title="What to watch" description="Leave the list empty to cover every matching job or dataset, including ones that appear later.">
            <FormGrid cols={2}>
              <Field label="Monitor type">
                <Select
                  value={form.type}
                  onChange={(e) => pickType(e.target.value as DataMonitorType)}
                  options={DATA_MONITOR_TYPES.map((t) => ({ value: t, label: `${DATA_MONITOR_TYPE_INFO[t].label} (${DATA_MONITOR_TYPE_INFO[t].kind}s)` }))}
                />
              </Field>
              <Field label="Name pattern" hint="Glob on the name, e.g. analytics.* or *_daily.">
                <Input mono value={form.target.pattern} onChange={(e) => setTarget({ pattern: e.target.value })} placeholder="every name" />
              </Field>
            </FormGrid>
            <Field label={kind === 'job' ? 'Jobs' : 'Datasets'}>
              <MultiSelect
                options={entityOptions}
                value={form.target.ids}
                onChange={(ids) => setTarget({ ids })}
                placeholder={`All ${kind === 'job' ? 'jobs' : 'datasets'}${form.target.pattern ? ' matching the pattern' : ''}`}
                emptyText={kind === 'job' ? 'No jobs reported yet' : 'No datasets reported yet'}
              />
            </Field>
            {kind === 'job' && (
              <FormGrid cols={2}>
                <Field label="Integration">
                  <Select
                    value={form.target.integration ?? ''}
                    onChange={(e) => setTarget({ integration: e.target.value || undefined })}
                    placeholder="Any integration"
                    options={[...new Set([...integrations, ...(form.target.integration ? [form.target.integration] : [])])].map((i) => ({ value: i, label: integrationLabel(i) }))}
                  />
                </Field>
                <div className="flex items-end pb-1">
                  <Toggle
                    checked={Boolean(form.target.topLevelOnly)}
                    onChange={(v) => setTarget({ topLevelOnly: v || undefined })}
                    label="Pipelines only"
                    description="Skip tasks and models inside a DAG or dbt run."
                  />
                </div>
              </FormGrid>
            )}
          </FormSection>
          <FormSection title="Condition" description={conditionHelp(form.type)}>
            <ConfigFields
              type={form.type}
              config={form.config}
              set={setConfig}
              pct={metricPct}
              columns={singleDataset.data?.fields.map((f) => f.name) ?? []}
            />
          </FormSection>
          <FormSection title="Notify" description="A service pages its on-call through the escalation policy; channels get a message. Issues always show up in Data observability.">
            <NotifyFields value={form} onChange={set} />
            <FormGrid cols={2}>
              <Field label="Monitor name">
                <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder={suggested} maxLength={200} />
              </Field>
              <div className="flex items-end pb-1">
                <Toggle checked={form.enabled} onChange={(enabled) => set({ enabled })} label="Enabled" description="Paused monitors keep their history but never alert." />
              </div>
            </FormGrid>
          </FormSection>
          {issues && issues.length > 0 && (
            <SectionCard title="Recent issues" className="mt-2" bodyClassName="p-0">
              <IssueTable issues={issues.slice(0, 20)} />
            </SectionCard>
          )}
        </div>
        <PreviewPanel preview={preview.data} error={preview.error} loading={preview.isFetching} />
      </div>
    </Modal>
  );
}

function suggestName(f: DataMonitorInput, template: DataMonitorTemplate | undefined, options: MultiOption[]): string {
  const base = template && template.type === f.type ? template.name : DATA_MONITOR_TYPE_INFO[f.type].label;
  if (f.target.ids.length === 1) {
    const label = options.find((o) => o.value === f.target.ids[0])?.label;
    if (label) return `${base}: ${f.target.kind === 'dataset' ? datasetShortName(label) : label}`;
  }
  if (f.target.pattern.trim()) return `${base}: ${f.target.pattern.trim()}`;
  return base;
}

function conditionHelp(type: DataMonitorType): string {
  switch (type) {
    case 'job_failed':
      return 'Any failed or aborted run counts. Retries that succeed close the issue.';
    case 'job_late':
      return 'Uses the cron below, else the job’s own schedule, else the cadence learned from its history.';
    case 'job_duration':
    case 'volume':
      return 'The expected band is learned from recent history (median ± sensitivity × MAD), so it follows seasonality without hand-tuned thresholds.';
    case 'freshness':
      return 'Measured from the last successful write reported by any producer.';
    case 'schema_change':
      return 'Compares every new schema version with the previous one.';
    case 'dbt_test':
      return 'dbt tests from run_results.json and OpenLineage data-quality assertions.';
    case 'column_threshold':
      return 'Uses the column profile reported with each write (dbt, Great Expectations or OpenLineage column metrics).';
  }
}

function ConfigFields({
  type,
  config,
  set,
  pct,
  columns,
}: {
  type: DataMonitorType;
  config: DataMonitorConfig;
  set: (patch: Partial<DataMonitorConfig>) => void;
  pct: boolean;
  columns: string[];
}) {
  const num = (key: keyof DataMonitorConfig) => (v: number | null) => set({ [key]: v ?? undefined });
  switch (type) {
    case 'job_failed':
      return (
        <FormGrid cols={2}>
          <Field label="Consecutive failures" hint="Alert only after this many failed runs in a row.">
            <NumberInput value={config.consecutive ?? 1} onChange={num('consecutive')} min={1} max={100} suffix="runs" />
          </Field>
        </FormGrid>
      );
    case 'job_late':
      return (
        <FormGrid cols={2}>
          <Field label="Expected schedule" hint="Cron; empty uses the job's schedule.">
            <Input mono value={config.cron ?? ''} onChange={(e) => set({ cron: e.target.value })} placeholder="0 2 * * *" />
          </Field>
          <Field label="Time zone" hint="IANA name, e.g. Europe/Berlin.">
            <Input value={config.timezone ?? ''} onChange={(e) => set({ timezone: e.target.value })} placeholder="UTC" />
          </Field>
          <Field label="Grace period" hint="Late when no run started this long after the scheduled time.">
            <NumberInput value={config.graceMinutes} onChange={num('graceMinutes')} min={0} placeholder="30" suffix="min" />
          </Field>
          <Field label="Must finish within" hint="SLA from the scheduled time; empty uses the job's SLA.">
            <NumberInput value={config.slaMinutes} onChange={num('slaMinutes')} min={1} placeholder="no SLA" suffix="min" />
          </Field>
          <Field label="Unscheduled jobs" hint="Expect a run at least this often when there is no cron.">
            <NumberInput value={config.expectedEveryMinutes} onChange={num('expectedEveryMinutes')} min={1} placeholder="learned" suffix="min" />
          </Field>
        </FormGrid>
      );
    case 'job_duration':
    case 'volume':
      return (
        <>
          <FormGrid cols={4}>
            <Field label="Sensitivity" hint="Lower alerts sooner.">
              <NumberInput value={config.sensitivity ?? 3} onChange={num('sensitivity')} min={0.5} max={10} step={0.5} suffix="σ" />
            </Field>
            <Field label="Learn from" hint="Recent history.">
              <NumberInput value={config.window ?? 30} onChange={num('window')} min={3} max={200} suffix={type === 'volume' ? 'writes' : 'runs'} />
            </Field>
            <Field label="Minimum history" hint="Before alerting.">
              <NumberInput value={config.minRuns ?? (type === 'volume' ? 7 : 5)} onChange={num('minRuns')} min={2} max={200} suffix={type === 'volume' ? 'writes' : 'runs'} />
            </Field>
            <Field label="Alert when">
              <Select
                value={config.direction ?? (type === 'volume' ? 'both' : 'above')}
                onChange={(e) => set({ direction: e.target.value as DataMonitorConfig['direction'] })}
                options={
                  type === 'volume'
                    ? [
                        { value: 'both', label: 'Too many or too few' },
                        { value: 'below', label: 'Too few rows' },
                        { value: 'above', label: 'Too many rows' },
                      ]
                    : [
                        { value: 'above', label: 'Slower than usual' },
                        { value: 'below', label: 'Faster than usual' },
                        { value: 'both', label: 'Either' },
                      ]
                }
              />
            </Field>
          </FormGrid>
          {type === 'volume' && (
            <FormGrid cols={2}>
              <Field label="Minimum rows" hint="Also alert below this absolute count.">
                <NumberInput value={config.minRows} onChange={num('minRows')} min={0} placeholder="none" />
              </Field>
              <Field label="Maximum rows" hint="Also alert above this absolute count.">
                <NumberInput value={config.maxRows} onChange={num('maxRows')} min={0} placeholder="none" />
              </Field>
            </FormGrid>
          )}
        </>
      );
    case 'freshness':
      return (
        <FormGrid cols={2}>
          <Field label="Maximum age" hint="Alert when no write arrived for this long.">
            <NumberInput value={config.maxHours ?? 24} onChange={num('maxHours')} min={0.05} step={1} suffix="hours" />
          </Field>
        </FormGrid>
      );
    case 'schema_change':
      return (
        <>
          <Toggle
            checked={Boolean(config.includeAdditive)}
            onChange={(v) => set({ includeAdditive: v })}
            label="Also report added columns"
            description="Added columns open info issues; dropped and retyped columns are always reported."
          />
          <FormGrid cols={2}>
            <Field label="Auto-resolve after" hint="Close the issue when no further change arrives.">
              <NumberInput value={config.autoResolveHours ?? 24} onChange={num('autoResolveHours')} min={0.1} suffix="hours" />
            </Field>
          </FormGrid>
        </>
      );
    case 'dbt_test':
      return (
        <>
          <Field label="Tests" hint="Glob on the test or assertion name; empty covers every test.">
            <Input mono value={config.testPattern ?? ''} onChange={(e) => set({ testPattern: e.target.value })} placeholder="not_null_* or unique_*" />
          </Field>
          <Toggle checked={Boolean(config.includeWarnings)} onChange={(v) => set({ includeWarnings: v })} label="Also alert on warnings" description="dbt tests configured with severity: warn." />
        </>
      );
    case 'column_threshold':
      return (
        <FormGrid cols={4}>
          <Field label="Column" hint="Empty checks every column.">
            <Input mono list="dm-columns" value={config.column ?? ''} onChange={(e) => set({ column: e.target.value })} placeholder="all columns" />
            <datalist id="dm-columns">
              {columns.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </Field>
          <Field label="Metric">
            <Select
              value={config.metric ?? 'null_rate'}
              onChange={(e) => set({ metric: e.target.value as ColumnMetricName })}
              options={COLUMN_METRICS.map((m) => ({ value: m, label: METRIC_LABEL[m] }))}
            />
          </Field>
          <Field label="Alert when">
            <Select value={config.op ?? '>'} onChange={(e) => set({ op: e.target.value as DataMonitorConfig['op'] })} options={COMPARATORS.map((o) => ({ value: o, label: o }))} />
          </Field>
          <Field label="Threshold">
            <NumberInput value={config.threshold} onChange={num('threshold')} suffix={pct ? '%' : undefined} placeholder="value" />
          </Field>
        </FormGrid>
      );
  }
}

const RESULT_ORDER = { alert: 0, pending: 1, no_data: 2, ok: 3 } as const;
const RESULT_TONE = { alert: 'rose', pending: 'amber', no_data: 'neutral', ok: 'emerald' } as const;
const RESULT_LABEL = { alert: 'Alert', pending: 'Pending', no_data: 'No data', ok: 'OK' } as const;

function PreviewPanel({ preview, error, loading }: { preview: DataMonitorPreview | undefined; error: Error | null; loading: boolean }) {
  const results = preview ? [...preview.results].sort((a, b) => RESULT_ORDER[a.status] - RESULT_ORDER[b.status] || a.name.localeCompare(b.name)) : [];
  return (
    <aside className="flex min-h-0 flex-col rounded-lg border border-zinc-800 bg-zinc-950/50 lg:sticky lg:top-0 lg:max-h-[70vh]">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
        <span className="text-[13px] font-semibold text-zinc-100">Preview</span>
        <span className="text-xs text-zinc-500">evaluated against current data</span>
        {loading && <Spinner className="ml-auto size-3.5" />}
      </div>
      {error && !preview ? (
        <div className="px-3 py-6 text-center text-xs text-zinc-500">{errorMessage(error)}</div>
      ) : !preview ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : (
        <>
          {error && <div className="border-b border-zinc-800 bg-amber-500/5 px-3 py-2 text-xs text-amber-200/90">{errorMessage(error)}</div>}
          <div className="grid grid-cols-4 gap-px border-b border-zinc-800 bg-zinc-800 text-center">
            {(
              [
                ['Matched', preview.matched, 'text-zinc-100'],
                ['Alerting', preview.alerting, preview.alerting ? 'text-rose-300' : 'text-zinc-100'],
                ['OK', preview.ok, 'text-emerald-300'],
                ['No data', preview.noData, 'text-zinc-400'],
              ] as const
            ).map(([label, value, tone]) => (
              <div key={label} className="bg-zinc-950 px-2 py-2">
                <div className={clsx('text-base font-semibold tabular-nums', tone)}>{value}</div>
                <div className="text-[10.5px] text-zinc-500">{label}</div>
              </div>
            ))}
          </div>
          {results.length ? (
            <ul className="min-h-0 flex-1 divide-y divide-zinc-800/60 overflow-y-auto">
              {results.slice(0, 200).map((r) => (
                <li key={`${r.kind}:${r.id}`} className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <Badge tone={RESULT_TONE[r.status]} className="shrink-0">
                      {RESULT_LABEL[r.status]}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-zinc-200" title={r.name}>
                      {r.kind === 'dataset' ? datasetShortName(r.name) : r.name}
                    </span>
                  </div>
                  {r.summary && <div className="mt-1 line-clamp-2 text-[11px] text-zinc-500">{r.summary}</div>}
                </li>
              ))}
            </ul>
          ) : (
            <div className="px-3 py-6 text-center text-xs text-zinc-500">Nothing matches this target yet. It will apply to matching jobs and datasets as they appear.</div>
          )}
        </>
      )}
    </aside>
  );
}
