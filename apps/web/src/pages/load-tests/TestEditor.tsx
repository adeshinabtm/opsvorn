import clsx from 'clsx';
import { CalendarClock, FileCode2, FileSpreadsheet, Filter, Gauge, KeyRound, Play, Plus, Save, Target, TriangleAlert, Upload, Workflow } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import {
  configErrors,
  EXECUTOR_META,
  formatDuration,
  maxVusOf,
  NOTIFY_ON,
  parseThreshold,
  planTotals,
  TEMPLATES,
  THRESHOLD_AGGS,
  THRESHOLD_METRICS,
  type DataFile,
  type LoadTest,
  type LoadTestConfig,
  type LoadTestNotify,
  type LoadTestOptions,
  type LoadTestSchedule,
  type Scenario,
  type TemplateId,
  type ThresholdSpec,
} from '@shared/loadtest';
import { ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { Field, FormGrid, FormSection, Input, KeyValueEditor, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { browserTimezone, formatBytes, timezones } from '../../lib/format';
import { useHosted } from '../../lib/auth';
import { useAction, useChannels, useDocumentTitle, useLocations, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { loadApi, paths, useApmServiceNames, useLoadSettings, useLoadTest, type ImportDraft, type LoadTestInput } from './api';
import { ProfileChart } from './charts';
import { AddLink, RemoveButton } from './FlowEditor';
import { ScriptCard, scenarioLine, scriptHints, STARTER_SCRIPT, useScriptAnalysis } from './ScriptEditor';
import { DurationInput, ScenarioEditor } from './ScenarioEditor';
import { CRON_PRESETS, describeCron, describeThreshold, fmtCount, fmtRps, newConfig, newScenario } from './util';

const MASK = '••••••••';
const DEFAULT_NOTIFY: LoadTestNotify = { channelIds: [], on: 'failure', page: false };

function fromTest(t: LoadTest): LoadTestInput {
  return {
    name: t.name,
    description: t.description,
    tags: t.tags,
    kind: t.kind,
    serviceId: t.serviceId,
    apmService: t.apmService,
    config: t.config,
    secrets: { ...t.secrets },
    locations: t.locations,
    schedule: t.schedule,
    notify: t.notify,
  };
}

function fromDraft(d: ImportDraft | undefined): LoadTestInput {
  return {
    name: d?.name ?? '',
    description: d?.description ?? '',
    tags: d?.tags ?? [],
    kind: d?.kind ?? 'flow',
    serviceId: null,
    apmService: d?.apmService ?? null,
    config: d?.config ?? newConfig(),
    secrets: Object.fromEntries((d?.secretNames ?? []).map((n) => [n, ''])),
    locations: d?.locations ?? [],
    schedule: d?.schedule ?? null,
    notify: d?.notify ?? DEFAULT_NOTIFY,
  };
}

/** /load-tests/new and /load-tests/:id/edit. */
export default function TestEditor() {
  const { id } = useParams();
  const location = useLocation();
  const test = useLoadTest(id);
  const draft = (location.state as { draft?: ImportDraft } | null)?.draft;
  useDocumentTitle(id ? `Edit ${test.data?.name ?? 'load test'}` : 'New load test');
  if (id && test.isLoading) return <LoadingState />;
  if (id && test.error) return <ErrorState error={test.error} onRetry={() => void test.refetch()} />;
  return <EditorForm key={id ?? 'new'} test={id ? test.data : undefined} initial={id && test.data ? fromTest(test.data) : fromDraft(draft)} imported={Boolean(draft)} />;
}

function EditorForm({ test, initial, imported }: { test: LoadTest | undefined; initial: LoadTestInput; imported: boolean }) {
  const navigate = useNavigate();
  const [form, setForm] = useState<LoadTestInput>(initial);
  const [showErrors, setShowErrors] = useState(false);
  const services = useServices();
  const settings = useLoadSettings();
  const set = <K extends keyof LoadTestInput>(key: K, value: LoadTestInput[K]) => setForm((f) => ({ ...f, [key]: value }));
  const setConfig = (patch: Partial<LoadTestConfig>) => setForm((f) => ({ ...f, config: { ...f.config, ...patch } }));
  const config = form.config;
  const isScript = form.kind === 'script';
  const analysis = useScriptAnalysis(config, isScript);
  const derived = isScript ? analysis.data : undefined;
  // A script's plan is whatever its options say; the server stores the same on save.
  const plan = isScript ? { scenarios: derived?.scenarios ?? config.scenarios, thresholds: derived?.thresholds ?? config.thresholds } : config;
  const flowStash = useRef<Partial<Record<LoadTest['kind'], LoadTestConfig>>>({});

  const problems = useMemo(() => {
    const out: string[] = [];
    if (!form.name.trim()) out.push('Give the test a name');
    if (form.kind === 'script') {
      if (derived) {
        out.push(...derived.errors.map((i) => (i.line ? `Line ${i.line}: ${i.message}` : i.message)));
        if (!derived.errors.length) out.push(...configErrors({ ...form.config, scenarios: derived.scenarios, thresholds: derived.thresholds }));
      }
      out.push(...scriptHints(form.config));
    } else {
      out.push(...configErrors(form.config));
    }
    for (const [name, value] of Object.entries(form.secrets)) if (value === '') out.push(`Secret ${name} needs a value`);
    if (form.notify.page && !form.serviceId) out.push('Paging needs a service: pick the service whose on-call is paged');
    return [...new Set(out)];
  }, [form, derived]);
  const totals = planTotals(plan.scenarios);

  /** New tests can switch between a flow and a script; each keeps its own draft. */
  const switchKind = (kind: LoadTest['kind']) => {
    if (kind === form.kind) return;
    flowStash.current[form.kind] = form.config;
    const shared = { baseUrl: config.baseUrl, variables: config.variables, dataFiles: config.dataFiles };
    const stashed = flowStash.current[kind];
    const own = { maxErrorRate: config.options.maxErrorRate, httpTimeoutMs: config.options.httpTimeoutMs };
    const next: LoadTestConfig = stashed
      ? { ...stashed, ...shared }
      : kind === 'script'
        ? { ...shared, scenarios: [], thresholds: [], options: JSON.parse(JSON.stringify(own)) as LoadTestOptions, script: STARTER_SCRIPT }
        : { ...newConfig(), ...shared };
    setForm((f) => ({ ...f, kind, config: next }));
  };
  const limits = settings.data?.settings;
  const overLimits = [
    limits && totals.vus > limits.maxVus ? `${fmtCount(totals.vus)} VUs (limit ${fmtCount(limits.maxVus)})` : null,
    limits && totals.rps !== null && totals.rps > limits.maxRps ? `${fmtRps(totals.rps)} (limit ${fmtRps(limits.maxRps)})` : null,
    limits && totals.durationSec > limits.maxDurationSec ? `${formatDuration(totals.durationSec)} of load (limit ${formatDuration(limits.maxDurationSec)})` : null,
  ].filter(Boolean) as string[];

  const save = useAction(
    async (andRun: boolean) => {
      const secrets = Object.fromEntries(Object.entries(form.secrets).filter(([, v]) => v !== ''));
      const body: LoadTestInput = { ...form, name: form.name.trim(), secrets };
      const saved = test ? await loadApi.update(test.id, body) : await loadApi.create(body);
      if (!andRun) return { saved, runId: null as string | null };
      try {
        const run = await loadApi.start(saved.id, {});
        return { saved, runId: run.id };
      } catch (err) {
        toast.error(`Saved, but the run didn't start: ${errorMessage(err)}`);
        return { saved, runId: null };
      }
    },
    {
      invalidate: ['load-tests', 'load-test', 'load-test-runs'],
      success: (r, andRun) => (andRun && !r.runId ? undefined : test ? 'Load test saved' : 'Load test created'),
      onSuccess: ({ saved, runId }) => navigate(runId ? paths.run(runId) : paths.test(saved.id)),
    },
  );
  const submit = (andRun: boolean) => {
    if (problems.length) {
      setShowErrors(true);
      toast.error(problems[0]!);
      return;
    }
    save.mutate(andRun);
  };

  const scenarioNames = config.scenarios.map((s) => s.name);
  const updateScenario = (i: number, s: Scenario) => setConfig({ scenarios: config.scenarios.map((x, j) => (j === i ? s : x)) });
  const applyTemplate = (i: number, id: TemplateId) => {
    const s = config.scenarios[i]!;
    const vus = Math.max(2, Math.min(50, maxVusOf(s.executor) || 10));
    const tpl = TEMPLATES[id];
    const executor = tpl.executor(vus);
    const thresholds = config.thresholds.length ? config.thresholds : tpl.thresholds;
    setConfig({ scenarios: config.scenarios.map((x, j) => (j === i ? { ...x, executor } : x)), thresholds });
    toast.success(`${tpl.label}: ${tpl.description}`);
  };
  const cancelTo = test ? paths.test(test.id) : paths.home;

  return (
    <>
      <PageHeader
        title={test ? `Edit ${test.name}` : imported ? 'Review imported test' : 'New load test'}
        description={
          test
            ? 'Changes apply to the next run; past runs keep the configuration they ran with.'
            : isScript
              ? 'Write or paste a k6 script. Opsvorn reads its options for the load profile and runs it unchanged.'
              : 'Describe the traffic: who does what, how many of them, and what “good” means.'
        }
        back={{ to: cancelTo, label: test ? test.name : 'Load tests' }}
        icon={<Gauge />}
        actions={
          <>
            <ButtonLink to={cancelTo} variant="ghost">
              Cancel
            </ButtonLink>
            <Button variant="secondary" icon={<Play />} onClick={() => submit(true)} loading={save.isPending && save.variables === true}>
              Save and run
            </Button>
            <Button variant="primary" icon={<Save />} onClick={() => submit(false)} loading={save.isPending && save.variables === false}>
              {test ? 'Save changes' : 'Create test'}
            </Button>
          </>
        }
      />
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-5">
          <Card className="px-4 py-5 sm:px-6">
            <FormSection title="Basics" description="How the test appears in lists, results and notifications.">
              <Field label="Name" required error={showErrors && !form.name.trim() ? 'Give the test a name' : undefined}>
                <Input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="Checkout under peak load" maxLength={200} autoFocus={!test} />
              </Field>
              <Field
                label="Type"
                hint={
                  test
                    ? 'Fixed once the test exists.'
                    : isScript
                      ? 'JavaScript using the k6 API, for logic a flow can’t express.'
                      : 'Requests, checks and extractions built here, no code.'
                }
              >
                {test ? (
                  <span className="inline-flex items-center gap-1.5 text-xs text-zinc-300 [&_svg]:size-3.5 [&_svg]:text-zinc-400">
                    {isScript ? <FileCode2 /> : <Workflow />}
                    {isScript ? 'k6 script' : 'Flow'}
                  </span>
                ) : (
                  <SegmentedControl<LoadTest['kind']>
                    value={form.kind}
                    onChange={switchKind}
                    options={[
                      { value: 'flow', label: 'Flow', icon: <Workflow /> },
                      { value: 'script', label: 'k6 script', icon: <FileCode2 /> },
                    ]}
                  />
                )}
              </Field>
              <Field label="Description">
                <Textarea rows={2} value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="What this test proves and when to run it." />
              </Field>
              <FormGrid>
                <Field label="Service" hint="Its on-call is paged when scheduled runs fail (if paging is on).">
                  <Select
                    value={form.serviceId ?? ''}
                    placeholder="No service"
                    options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
                    onChange={(e) => set('serviceId', e.target.value || null)}
                  />
                </Field>
                <ApmServiceField value={form.apmService} onChange={(v) => set('apmService', v)} />
              </FormGrid>
              <Field label="Tags">
                <TagInput value={form.tags} onChange={(v) => set('tags', v)} placeholder="checkout, nightly…" />
              </Field>
            </FormSection>
            <FormSection
              title="Target"
              description={
                isScript ? (
                  <>
                    The script reads the base URL as <code className="text-zinc-300">__ENV.BASE_URL</code> and each variable and secret as{' '}
                    <code className="text-zinc-300">__ENV.NAME</code>. Secrets are redacted from its logs.
                  </>
                ) : (
                  <>
                    Step URLs that start with / use the base URL. Use <code className="text-zinc-300">{'{{name}}'}</code> for variables and{' '}
                    <code className="text-zinc-300">{'{{secrets.NAME}}'}</code> for secrets anywhere in a request.
                  </>
                )
              }
            >
              <Field label="Base URL" hint="Hosts must be on the allowlist (local and private addresses always are).">
                <Input mono value={config.baseUrl} onChange={(e) => setConfig({ baseUrl: e.target.value })} placeholder="https://staging.shop.example.com" />
              </Field>
              <FormGrid>
                <Field label="Variables" hint="Runs and CI can override them.">
                  <KeyValueEditor value={config.variables} onChange={(variables) => setConfig({ variables })} keyPlaceholder="name" valuePlaceholder="value" addLabel="Add variable" />
                </Field>
                <Field label="Secrets" hint="Encrypted at rest, never shown again, redacted from results.">
                  <SecretsEditor value={form.secrets} onChange={(v) => set('secrets', v)} />
                </Field>
              </FormGrid>
            </FormSection>
          </Card>

          {isScript ? (
            <Card className="px-4 py-5 sm:px-6" id="script">
              <ScriptCard
                value={config.script ?? ''}
                onChange={(script) => setConfig({ script })}
                name={form.name}
                analysis={derived}
                pending={analysis.pending}
                hints={scriptHints(config)}
                dataFiles={config.dataFiles.map((f) => f.name)}
              />
            </Card>
          ) : (
          <div className="flex flex-col gap-3" id="scenarios">
            <div className="flex items-end justify-between gap-3">
              <div>
                <h2 className="text-[15px] font-semibold text-zinc-50">Scenarios</h2>
                <p className="mt-0.5 text-xs text-zinc-500">Each scenario is a user journey with its own load shape. They run at the same time; offset them with “Start after”.</p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                icon={<Plus />}
                onClick={() => setConfig({ scenarios: [...config.scenarios, newScenario(uniqueName('scenario', scenarioNames))] })}
                disabled={config.scenarios.length >= 20}
              >
                Add scenario
              </Button>
            </div>
            {config.scenarios.map((s, i) => (
              <ScenarioEditor
                key={i}
                scenario={s}
                onChange={(next) => updateScenario(i, next)}
                onDuplicate={() => setConfig({ scenarios: [...config.scenarios, { ...structuredClone(s), name: uniqueName(s.name, scenarioNames) }] })}
                onRemove={config.scenarios.length > 1 ? () => setConfig({ scenarios: config.scenarios.filter((_, j) => j !== i) }) : null}
                onTemplate={(id) => applyTemplate(i, id)}
                dataFiles={config.dataFiles}
                duplicateName={scenarioNames.indexOf(s.name) !== i}
              />
            ))}
          </div>
          )}

          <Card className="px-4 py-5 sm:px-6">
            {isScript ? (
              <FormSection
                title="Thresholds"
                description={
                  <>
                    From the script’s <code className="text-zinc-300">options.thresholds</code>: edit them there. A run fails when any of them fails.
                  </>
                }
              >
                <ScriptThresholds thresholds={plan.thresholds} />
              </FormSection>
            ) : (
              <FormSection
                title="Thresholds"
                description="Pass/fail criteria, k6 style. A run fails when any threshold fails; abort-on-fail stops it early so a broken release doesn't keep hammering the service."
              >
                <ThresholdsEditor value={config.thresholds} onChange={(thresholds) => setConfig({ thresholds })} />
              </FormSection>
            )}
            <FormSection
              title="Test data"
              description={
                isScript ? (
                  <>
                    Files the script reads with <code className="text-zinc-300">open('users.csv')</code>, by name. Wrap them in a{' '}
                    <code className="text-zinc-300">SharedArray</code> to parse them once per VU.
                  </>
                ) : (
                  'CSV files with a header row. Bind one to a scenario and each iteration reads a row; columns become variables.'
                )
              }
            >
              <DataFilesEditor value={config.dataFiles} onChange={(dataFiles) => setConfig({ dataFiles })} />
            </FormSection>
            <FormSection
              title="Options"
              description={isScript ? 'Everything else (TLS, redirects, tags, user agent) comes from the script’s options.' : 'How the virtual users behave on the wire.'}
            >
              {isScript ? (
                <ScriptOptionsEditor value={config.options} onChange={(options) => setConfig({ options })} defaultMaxErrorRate={limits?.defaultMaxErrorRate ?? null} />
              ) : (
                <OptionsEditor value={config.options} onChange={(options) => setConfig({ options })} defaultMaxErrorRate={limits?.defaultMaxErrorRate ?? null} />
              )}
            </FormSection>
            <FormSection title="Schedule and alerts" description="Run it nightly or before every release, and tell people when results change.">
              <ScheduleEditor value={form.schedule} onChange={(v) => set('schedule', v)} />
              <LocationsField value={form.locations} onChange={(v) => set('locations', v)} script={isScript} allowOnServer={Boolean(limits?.allowScriptsOnServer)} />
              <NotifyEditor value={form.notify} onChange={(v) => set('notify', v)} hasService={Boolean(form.serviceId)} />
            </FormSection>
          </Card>
        </div>

        <aside className="flex min-w-0 flex-col gap-5 xl:sticky xl:top-20">
          <SectionCard title="Load profile" icon={<Gauge />} bodyClassName="p-4">
            <ProfileChart scenarios={plan.scenarios} height={170} />
            <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
              <Total label="Peak VUs" value={fmtCount(totals.vus)} />
              {totals.rps !== null ? (
                <Total label="Peak requests" value={fmtRps(totals.rps)} hint="Requests per second at the peak of the arrival-rate scenarios" />
              ) : (
                <Total label="Model" value="Closed" hint="Virtual users loop through the flow as fast as responses come back; arrival-rate executors fix the rate instead." />
              )}
              <Total label="Duration" value={formatDuration(totals.durationSec)} />
            </dl>
            <ul className="mt-3 flex flex-col gap-1 border-t border-zinc-800/70 pt-3 text-xs text-zinc-400">
              {plan.scenarios.map((s, i) => (
                <li key={i} className="flex justify-between gap-3">
                  <span className="truncate font-mono text-zinc-300">{s.name}</span>
                  <span className="shrink-0 text-zinc-500">
                    {isScript ? scenarioLine(s) : `${EXECUTOR_META[s.executor.type].label} · ${countRequests(s)} request${countRequests(s) === 1 ? '' : 's'}/iteration`}
                  </span>
                </li>
              ))}
              {isScript && !plan.scenarios.length && <li className="text-zinc-500">The script’s options define the scenarios.</li>}
            </ul>
            {overLimits.length > 0 && (
              <div className="mt-3 flex gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-200">
                <TriangleAlert className="mt-px size-3.5 shrink-0" />
                <span>
                  Above the limits: {overLimits.join(', ')}. Runs will be refused until an owner raises them under{' '}
                  <Link to="/load-tests?tab=settings" className="underline underline-offset-2">
                    Settings
                  </Link>
                  .
                </span>
              </div>
            )}
          </SectionCard>
          <SectionCard
            title={isScript && !derived ? 'Checking the script…' : problems.length ? `${problems.length} thing${problems.length === 1 ? '' : 's'} to fix` : 'Ready to run'}
            icon={problems.length ? <TriangleAlert /> : <Target />}
            bodyClassName="p-4"
          >
            {problems.length ? (
              <ul className={clsx('flex flex-col gap-1.5 text-xs', showErrors ? 'text-rose-200' : 'text-zinc-400')} data-testid="editor-problems">
                {problems.slice(0, 10).map((p) => (
                  <li key={p} className="flex gap-2">
                    <span className={clsx('mt-1.5 size-1.5 shrink-0 rounded-full', showErrors ? 'bg-rose-400' : 'bg-zinc-600')} />
                    {p}
                  </li>
                ))}
                {problems.length > 10 && <li className="text-zinc-500">…and {problems.length - 10} more</li>}
              </ul>
            ) : isScript ? (
              <p className="text-xs leading-relaxed text-zinc-400">
                A k6 script with {plan.scenarios.length} scenario{plan.scenarios.length === 1 ? '' : 's'} and {plan.thresholds.length} threshold
                {plan.thresholds.length === 1 ? '' : 's'}
                {derived?.hasSetup ? ', setup()' : ''}
                {derived?.hasTeardown ? ', teardown()' : ''}
                {form.schedule?.enabled ? `, scheduled ${describeCron(form.schedule.cron).toLowerCase()}` : ''}.
              </p>
            ) : (
              <p className="text-xs leading-relaxed text-zinc-400">
                {config.scenarios.length} scenario{config.scenarios.length === 1 ? '' : 's'}, {totals.httpSteps} request step{totals.httpSteps === 1 ? '' : 's'}, {config.thresholds.length} threshold
                {config.thresholds.length === 1 ? '' : 's'}
                {form.schedule?.enabled ? `, scheduled ${describeCron(form.schedule.cron).toLowerCase()}` : ''}.
              </p>
            )}
          </SectionCard>
        </aside>
      </div>
    </>
  );
}

function Total({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg bg-zinc-950/50 px-2 py-1.5" title={hint}>
      <dt className="text-[10px] tracking-wide text-zinc-500 uppercase">{label}</dt>
      <dd className="mt-0.5 text-sm font-semibold text-zinc-100 tabular">{value}</dd>
    </div>
  );
}

function countRequests(s: Scenario): number {
  const walk = (steps: Scenario['flow']): number => steps.reduce((n, x) => n + (x.kind === 'group' ? walk(x.steps) : x.kind === 'sleep' ? 0 : 1), 0);
  return walk(s.flow);
}

function uniqueName(base: string, taken: string[]): string {
  const stem = base.replace(/_\d+$/, '');
  for (let i = 2; ; i++) if (!taken.includes(`${stem}_${i}`)) return `${stem}_${i}`;
}

function ApmServiceField({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const names = useApmServiceNames();
  return (
    <Field label="APM service" hint="Overlays its latency and errors on the run and links the run’s traces.">
      <Input value={value ?? ''} onChange={(e) => onChange(e.target.value.trim() ? e.target.value : null)} placeholder="checkout-api" list="lt-apm-services" mono />
      <datalist id="lt-apm-services">
        {(names.data ?? []).map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
    </Field>
  );
}

// ---------------------------------------------------------------- secrets

interface SecretRow {
  name: string;
  value: string;
  stored: boolean;
}

function SecretsEditor({ value, onChange }: { value: Record<string, string | null>; onChange: (v: Record<string, string | null>) => void }) {
  const [rows, setRows] = useState<SecretRow[]>(() => Object.entries(value).map(([name, v]) => ({ name, value: v === MASK ? '' : (v ?? ''), stored: v === MASK })));
  const commit = (next: SecretRow[]) => {
    setRows(next);
    const out: Record<string, string | null> = {};
    for (const r of next) if (r.name.trim()) out[r.name.trim()] = r.stored && !r.value ? MASK : r.value;
    onChange(out);
  };
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input
            inputSize="sm"
            mono
            aria-label="Secret name"
            className="min-w-0 basis-2/5"
            value={r.name}
            disabled={r.stored}
            placeholder="API_TOKEN"
            onChange={(e) => commit(rows.map((x, j) => (j === i ? { ...x, name: e.target.value.replace(/[^A-Za-z0-9_]/g, '_') } : x)))}
          />
          <Input
            inputSize="sm"
            mono
            type="password"
            autoComplete="new-password"
            aria-label="Secret value"
            className="min-w-0 flex-1"
            value={r.value}
            leading={<KeyRound />}
            placeholder={r.stored ? 'saved' : 'value'}
            title={r.stored ? 'Stored encrypted. Type a new value to replace it.' : undefined}
            onChange={(e) => commit(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
          />
          <RemoveButton label="Remove secret" onClick={() => commit(rows.filter((_, j) => j !== i))} />
        </div>
      ))}
      <AddLink onClick={() => setRows([...rows, { name: '', value: '', stored: false }])}>Add secret</AddLink>
    </div>
  );
}

// ---------------------------------------------------------------- thresholds

const METRIC_GROUPS: Array<{ label: string; prefix: (m: string) => boolean }> = [
  { label: 'HTTP', prefix: (m) => m.startsWith('http_') || m === 'checks' || m.startsWith('data_') },
  { label: 'Iterations', prefix: (m) => m.startsWith('iteration') || m === 'dropped_iterations' || m === 'group_duration' || m === 'vus_max' },
  { label: 'WebSocket', prefix: (m) => m.startsWith('ws_') },
  { label: 'Browser', prefix: (m) => m.startsWith('browser_') },
];

const CONDITION_EXAMPLES: Record<string, string> = { trend: 'p(95)<500', rate: 'rate<0.01', counter: 'count>100', gauge: 'value<100' };

function splitMetric(metric: string): { name: string; tags: string } {
  const m = /^\s*([a-z_][a-z0-9_]*)\s*(?:\{(.*)\})?\s*$/i.exec(metric);
  return m ? { name: m[1]!, tags: m[2] ?? '' } : { name: metric, tags: '' };
}

function ThresholdsEditor({ value, onChange }: { value: ThresholdSpec[]; onChange: (v: ThresholdSpec[]) => void }) {
  const update = (i: number, patch: Partial<ThresholdSpec>) => onChange(value.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  // Rows whose tag filter was opened while still empty.
  const [filtering, setFiltering] = useState<ReadonlySet<number>>(new Set());
  return (
    <div className="flex flex-col gap-2">
      {value.map((t, i) => {
        const { name, tags } = splitMetric(t.metric);
        const meta = THRESHOLD_METRICS[name];
        let error: string | null = null;
        let sentence: string | null = null;
        try {
          const parsed = parseThreshold(t);
          sentence = describeThreshold(parsed.metric, t.condition);
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        return (
          <div key={i} className="rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-2" data-testid="threshold">
            <div className="flex items-center gap-1.5">
              <Select inputSize="sm" aria-label="Metric" className="min-w-0 flex-1" value={name} onChange={(e) => update(i, { metric: tags ? `${e.target.value}{${tags}}` : e.target.value })}>
                {METRIC_GROUPS.map((g) => (
                  <optgroup key={g.label} label={g.label}>
                    {Object.entries(THRESHOLD_METRICS)
                      .filter(([m]) => g.prefix(m))
                      .map(([m, info]) => (
                        <option key={m} value={m}>
                          {info.label} · {m}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </Select>
              <div className="w-32 shrink-0">
                <Input
                  inputSize="sm"
                  mono
                  aria-label="Condition"
                  className={clsx(error && 'border-rose-500/60')}
                  value={t.condition}
                  placeholder={CONDITION_EXAMPLES[meta?.kind ?? 'trend']}
                  onChange={(e) => update(i, { condition: e.target.value })}
                />
              </div>
              {!tags && !filtering.has(i) && (
                <IconButton size="sm" label="Only some requests (tag filter)" onClick={() => setFiltering(new Set(filtering).add(i))}>
                  <Filter />
                </IconButton>
              )}
              <RemoveButton
                label="Remove threshold"
                onClick={() => {
                  onChange(value.filter((_, j) => j !== i));
                  setFiltering(new Set([...filtering].filter((j) => j !== i).map((j) => (j > i ? j - 1 : j))));
                }}
              />
            </div>
            {(tags || filtering.has(i)) && (
              <Input
                inputSize="sm"
                mono
                aria-label="Tag filter"
                className="mt-1.5"
                leading={<Filter />}
                value={tags}
                autoFocus={!tags}
                placeholder='step:"Place order", status:500, scenario:shoppers'
                onChange={(e) => update(i, { metric: e.target.value.trim() ? `${name}{${e.target.value}}` : name })}
              />
            )}
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 pl-0.5">
              <span className={clsx('min-w-0 flex-1 text-xs', error ? 'text-rose-300' : 'text-zinc-500')}>
                {error ?? sentence}
                {!error && meta && <span className="text-zinc-600"> · {THRESHOLD_AGGS[meta.kind].join(', ')}</span>}
              </span>
              <Toggle size="sm" checked={Boolean(t.abortOnFail)} onChange={(v) => update(i, { abortOnFail: v || undefined, delayAbortEval: v ? t.delayAbortEval : undefined })} label="Abort the run when it fails" />
              {t.abortOnFail && (
                <div className="flex items-center gap-1.5 text-xs text-zinc-500">
                  after
                  <div className="w-20">
                    <DurationInput small value={t.delayAbortEval} onChange={(v) => update(i, { delayAbortEval: v })} placeholder="0s" />
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })}
      <div className="flex flex-wrap gap-1.5">
        <AddLink onClick={() => onChange([...value, { metric: 'http_req_duration', condition: 'p(95)<500' }])}>Add threshold</AddLink>
        {!value.some((t) => t.metric === 'checks') && <AddLink onClick={() => onChange([...value, { metric: 'checks', condition: 'rate>0.99' }])}>Checks pass</AddLink>}
        {!value.some((t) => t.metric === 'http_req_failed') && <AddLink onClick={() => onChange([...value, { metric: 'http_req_failed', condition: 'rate<0.01' }])}>Error rate</AddLink>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- data files

function DataFilesEditor({ value, onChange }: { value: DataFile[]; onChange: (v: DataFile[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState<number | null>(null);
  const add = (file: DataFile) => {
    const taken = new Set(value.map((f) => f.name));
    let name = file.name;
    for (let i = 2; taken.has(name); i++) name = file.name.replace(/(\.csv)?$/i, `_${i}$1`);
    onChange([...value, { ...file, name }]);
    setOpen(value.length);
  };
  return (
    <div className="flex flex-col gap-2">
      {value.map((f, i) => {
        const lines = f.content.split(/\r?\n/).filter((l) => l.trim());
        const bytes = new TextEncoder().encode(f.content).length;
        return (
          <div key={i} className="rounded-lg border border-zinc-800/80 bg-zinc-950/30">
            <div className="flex items-center gap-2 px-2.5 py-1.5">
              <FileSpreadsheet className="size-4 shrink-0 text-emerald-300/80" />
              <button type="button" className="min-w-0 flex-1 cursor-pointer truncate text-left font-mono text-xs text-zinc-200" onClick={() => setOpen(open === i ? null : i)}>
                {f.name}
              </button>
              <span className="shrink-0 text-[11px] text-zinc-500">
                {Math.max(0, lines.length - 1).toLocaleString()} rows · {(lines[0] ?? '').split(',').length} columns · {formatBytes(bytes)}
              </span>
              <RemoveButton label={`Remove ${f.name}`} onClick={() => onChange(value.filter((_, j) => j !== i))} />
            </div>
            {open === i && (
              <div className="flex flex-col gap-2 border-t border-zinc-800/80 p-2.5">
                <Input inputSize="sm" mono aria-label="File name" value={f.name} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <Textarea mono rows={6} value={f.content} spellCheck={false} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)))} />
                <p className="text-[11px] text-zinc-500">Columns: {(lines[0] ?? '').split(',').map((c) => `{{${c.trim()}}}`).join(' ')}</p>
              </div>
            )}
          </div>
        );
      })}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" icon={<Upload />} onClick={() => input.current?.click()}>
          Upload CSV
        </Button>
        <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => add({ name: 'users.csv', content: 'email,password\nalice@example.com,secret1\nbob@example.com,secret2\n' })}>
          New file
        </Button>
        <input
          ref={input}
          type="file"
          accept=".csv,text/csv,text/plain"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            if (file.size > 1_500_000) {
              toast.error('Data files can be at most 1.5 MB');
              return;
            }
            void file.text().then((content) => add({ name: file.name, content }));
          }}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- options, schedule, alerts

function ScriptThresholds({ thresholds }: { thresholds: ThresholdSpec[] }) {
  if (!thresholds.length) return <p className="text-xs text-zinc-500">The script has no thresholds, so its runs pass unless the error circuit breaker trips.</p>;
  return (
    <ul className="flex flex-col gap-1.5" data-testid="script-thresholds">
      {thresholds.map((t, i) => {
        let sentence: string;
        try {
          sentence = describeThreshold(parseThreshold(t).metric, t.condition);
        } catch (err) {
          sentence = err instanceof Error ? err.message : String(err);
        }
        return (
          <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 rounded-lg border border-zinc-800/80 bg-zinc-950/30 px-2.5 py-1.5">
            <span className="min-w-0 font-mono text-xs text-zinc-200">{t.metric}</span>
            <span className="font-mono text-xs text-zinc-100">{t.condition}</span>
            {t.abortOnFail && <span className="rounded bg-orange-500/12 px-1.5 text-[11px] text-orange-300 ring-1 ring-orange-500/25">aborts the run</span>}
            <span className="w-full text-[11px] text-zinc-500">{sentence}</span>
          </li>
        );
      })}
    </ul>
  );
}

function ScriptOptionsEditor({ value, onChange, defaultMaxErrorRate }: { value: LoadTestOptions; onChange: (v: LoadTestOptions) => void; defaultMaxErrorRate: number | null }) {
  return (
    <FormGrid>
      <Field label="Default request timeout" hint="For requests without a timeout param.">
        <NumberInput value={value.httpTimeoutMs ?? null} onChange={(v) => onChange({ ...value, httpTimeoutMs: v ?? undefined })} min={100} placeholder="60000" suffix="ms" />
      </Field>
      <Field label="Error circuit breaker" hint={`Abort when errors over 10 s pass this.${defaultMaxErrorRate !== null ? ` Default ${defaultMaxErrorRate}%.` : ''}`}>
        <NumberInput value={value.maxErrorRate ?? null} onChange={(v) => onChange({ ...value, maxErrorRate: v })} min={0} max={100} placeholder={defaultMaxErrorRate !== null ? String(defaultMaxErrorRate) : 'off'} suffix="%" />
      </Field>
    </FormGrid>
  );
}

function OptionsEditor({ value, onChange, defaultMaxErrorRate }: { value: LoadTestOptions; onChange: (v: LoadTestOptions) => void; defaultMaxErrorRate: number | null }) {
  const set = (patch: Partial<LoadTestOptions>) => onChange({ ...value, ...patch });
  return (
    <>
      <FormGrid cols={3}>
        <Field label="Request timeout">
          <NumberInput value={value.httpTimeoutMs ?? null} onChange={(v) => set({ httpTimeoutMs: v ?? undefined })} min={100} placeholder="30000" suffix="ms" />
        </Field>
        <Field label="Error circuit breaker" hint={`Abort when errors over 10 s pass this.${defaultMaxErrorRate !== null ? ` Default ${defaultMaxErrorRate}%.` : ''}`}>
          <NumberInput value={value.maxErrorRate ?? null} onChange={(v) => set({ maxErrorRate: v })} min={0} max={100} placeholder={defaultMaxErrorRate !== null ? String(defaultMaxErrorRate) : 'off'} suffix="%" />
        </Field>
        <Field label="Max redirects">
          <NumberInput value={value.maxRedirects ?? null} onChange={(v) => set({ maxRedirects: v ?? undefined })} min={0} max={50} placeholder="10" />
        </Field>
      </FormGrid>
      <Field label="User agent">
        <Input mono value={value.userAgent ?? ''} onChange={(e) => set({ userAgent: e.target.value || undefined })} placeholder="Opsvorn-LoadTest/1.0 (default)" />
      </Field>
      <div className="flex flex-col gap-3">
        <Toggle
          checked={Boolean(value.freshConnections)}
          onChange={(v) => set({ freshConnections: v || undefined })}
          label="New connection every iteration"
          description="Like real first-time visitors: new TCP and TLS handshakes instead of keep-alive per VU."
        />
        <Toggle checked={Boolean(value.insecureTls)} onChange={(v) => set({ insecureTls: v || undefined })} label="Accept invalid certificates" description="For staging hosts with self-signed TLS." />
      </div>
    </>
  );
}

function ScheduleEditor({ value, onChange }: { value: LoadTestSchedule | null; onChange: (v: LoadTestSchedule | null) => void }) {
  const tzs = useMemo(() => timezones(), []);
  const on = Boolean(value?.enabled);
  return (
    <div className="flex flex-col gap-3">
      <Toggle
        checked={on}
        onChange={(v) => onChange(v ? { enabled: true, cron: value?.cron ?? '0 2 * * *', timezone: value?.timezone ?? browserTimezone() } : value ? { ...value, enabled: false } : null)}
        label={
          <span className="inline-flex items-center gap-1.5">
            <CalendarClock className="size-3.5 text-zinc-400" />
            Run on a schedule
          </span>
        }
        description="Scheduled runs compare against the baseline, notify on failure and can page."
      />
      {on && value && (
        <FormGrid>
          <Field label="Cron" hint={describeCron(value.cron)}>
            <Input mono value={value.cron} onChange={(e) => onChange({ ...value, cron: e.target.value })} placeholder="0 2 * * *" />
            <div className="mt-1.5 flex flex-wrap gap-1">
              {CRON_PRESETS.map((p) => (
                <button
                  key={p.cron}
                  type="button"
                  onClick={() => onChange({ ...value, cron: p.cron })}
                  className={clsx(
                    'cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] transition-colors',
                    value.cron.trim() === p.cron ? 'bg-accent-500/20 text-accent-200 ring-1 ring-accent-500/40' : 'bg-zinc-800/70 text-zinc-400 hover:text-zinc-200',
                  )}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </Field>
          <Field label="Time zone">
            <Select value={value.timezone} options={tzs.map((z) => ({ value: z, label: z }))} onChange={(e) => onChange({ ...value, timezone: e.target.value })} />
          </Field>
        </FormGrid>
      )}
    </div>
  );
}

function LocationsField({ value, onChange, script, allowOnServer }: { value: string[]; onChange: (v: string[]) => void; script: boolean; allowOnServer: boolean }) {
  const locations = useLocations();
  const onServer = !value.length || value.some((id) => locations.data?.find((l) => l.id === id)?.local);
  const hosted = useHosted();
  const blocked = script && !allowOnServer && onServer;
  return (
    <Field
      label="Locations"
      hint={
        blocked && hosted ? (
          <span className="text-amber-300">
            k6 scripts run in your own network. Choose a{' '}
            <Link to="/locations" className="underline underline-offset-2">
              private location
            </Link>
            .
          </span>
        ) : blocked ? (
          <span className="text-amber-300">
            k6 scripts run JavaScript, so they run on private locations unless an owner allows them on this server under{' '}
            <Link to="/load-tests?tab=settings" className="underline underline-offset-2">
              Settings
            </Link>
            .
          </span>
        ) : (
          'Where the load comes from; it is split between them. Private locations run it on your own agents.'
        )
      }
    >
      <MultiSelect
        value={value}
        onChange={onChange}
        placeholder={hosted ? 'Opsvorn' : 'This server'}
        options={(locations.data ?? []).map((l) => ({ value: l.id, label: l.name, hint: `${l.region}${l.online || l.local ? '' : ' · offline'}` }))}
      />
    </Field>
  );
}

const NOTIFY_LABELS: Record<LoadTestNotify['on'], string> = {
  always: 'After every run',
  failure: 'When a run fails',
  change: 'When the result changes',
  never: 'Never',
};

function NotifyEditor({ value, onChange, hasService }: { value: LoadTestNotify; onChange: (v: LoadTestNotify) => void; hasService: boolean }) {
  const channels = useChannels();
  return (
    <>
      <FormGrid>
        <Field
          label="Notify channels"
          aside={
            <Link to="/channels" className="text-[11px] text-accent-300 hover:text-accent-200">
              Manage channels
            </Link>
          }
        >
          <MultiSelect
            value={value.channelIds}
            onChange={(channelIds) => onChange({ ...value, channelIds })}
            placeholder="No channels"
            emptyText="No channels yet"
            options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
          />
        </Field>
        <Field label="Post results">
          <Select value={value.on} options={NOTIFY_ON.map((o) => ({ value: o, label: NOTIFY_LABELS[o] }))} onChange={(e) => onChange({ ...value, on: e.target.value as LoadTestNotify['on'] })} />
        </Field>
      </FormGrid>
      <Toggle
        checked={value.page}
        onChange={(page) => onChange({ ...value, page })}
        disabled={!hasService && !value.page}
        label="Page the on-call when a scheduled run fails"
        description={hasService ? 'Opens an incident on the service; the next passing run resolves it.' : 'Pick a service under Basics first.'}
      />
    </>
  );
}
