import clsx from 'clsx';
import { Copy, Database, MonitorPlay, MoreHorizontal, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  DATA_MODES,
  DATA_ORDERS,
  DEFAULT_GRACEFUL_STOP,
  DEFAULT_MAX_DURATION,
  EXECUTOR_META,
  EXECUTOR_TYPES,
  formatDuration,
  maxVusOf,
  MAX_BROWSER_VUS,
  parseDuration,
  peakArrivalRate,
  TEMPLATE_IDS,
  TEMPLATES,
  type DataFile,
  type ExecutorConfig,
  type ExecutorType,
  type Scenario,
  type Stage,
  type TemplateId,
} from '@shared/loadtest';
import { Field, FormGrid, Input, NumberInput, Select, Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Card } from '../../components/ui';
import { AddLink, FlowEditor, RemoveButton } from './FlowEditor';

const MODEL_BADGE = {
  closed: { tone: 'sky', label: 'closed model' },
  open: { tone: 'amber', label: 'open model' },
  iterations: { tone: 'violet', label: 'iterations' },
} as const;

/** One scenario: its load shape (executor), data binding, browser mode and flow. */
export function ScenarioEditor({
  scenario,
  onChange,
  onDuplicate,
  onRemove,
  onTemplate,
  dataFiles,
  duplicateName,
}: {
  scenario: Scenario;
  onChange: (s: Scenario) => void;
  onDuplicate: () => void;
  onRemove: (() => void) | null;
  onTemplate: (id: TemplateId) => void;
  dataFiles: DataFile[];
  duplicateName: boolean;
}) {
  const ex = scenario.executor;
  const meta = EXECUTOR_META[ex.type];
  const setEx = (patch: Partial<ExecutorConfig>) => onChange({ ...scenario, executor: { ...ex, ...patch } });
  return (
    <Card className="overflow-visible" data-testid="scenario">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-2.5">
        <div className="w-56 max-w-full">
          <Input
            aria-label="Scenario name"
            className={clsx('font-mono', duplicateName && 'border-rose-500/60')}
            inputSize="sm"
            value={scenario.name}
            onChange={(e) => onChange({ ...scenario, name: e.target.value.replace(/\s+/g, '_') })}
            title="Tags every metric from this scenario"
          />
        </div>
        <Badge tone={MODEL_BADGE[meta.model].tone}>{MODEL_BADGE[meta.model].label}</Badge>
        {scenario.browser && (
          <Badge tone="emerald" icon={<MonitorPlay />}>
            browser VUs
          </Badge>
        )}
        {scenario.data && (
          <Badge tone="slate" icon={<Database />}>
            {scenario.data.file}
          </Badge>
        )}
        <div className="flex-1" />
        <Menu
          align="right"
          trigger={({ toggle }) => (
            <button type="button" onClick={toggle} aria-label="Scenario actions" className="flex size-7 cursor-pointer items-center justify-center rounded text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
              <MoreHorizontal className="size-4" />
            </button>
          )}
          items={[
            { label: 'Duplicate scenario', icon: <Copy />, onClick: onDuplicate },
            ...(onRemove ? (['divider', { label: 'Delete scenario', icon: <Trash2 />, onClick: onRemove, danger: true }] as const) : []),
          ]}
        />
      </div>
      <div className="flex flex-col gap-5 p-4">
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Templates</span>
            {TEMPLATE_IDS.map((id) => (
              <button
                key={id}
                type="button"
                title={TEMPLATES[id].description}
                onClick={() => onTemplate(id)}
                className="cursor-pointer rounded-md bg-zinc-800/70 px-2 py-0.5 text-[11px] text-zinc-300 transition-colors hover:bg-accent-500/15 hover:text-accent-200"
              >
                {TEMPLATES[id].label}
              </button>
            ))}
          </div>
          <FormGrid cols={2}>
            <Field label="Executor" hint={meta.description}>
              <Select
                value={ex.type}
                options={EXECUTOR_TYPES.map((t) => ({ value: t, label: EXECUTOR_META[t].label }))}
                onChange={(e) => onChange({ ...scenario, executor: switchExecutor(ex, e.target.value as ExecutorType) })}
              />
            </Field>
            <div className="hidden sm:block" />
          </FormGrid>
          <ExecutorFields ex={ex} set={setEx} />
        </section>

        <section className="grid grid-cols-1 gap-4 border-t border-zinc-800/70 pt-4 sm:grid-cols-2">
          <div className="flex flex-col gap-2">
            <Field label="Test data" hint={dataFiles.length ? 'Each iteration reads a CSV row; columns become {{column}} variables.' : 'Add a CSV under Data and options to feed users, products or ids.'}>
              <Select
                value={scenario.data?.file ?? ''}
                disabled={!dataFiles.length && !scenario.data}
                placeholder="No data file"
                options={[...dataFiles.map((f) => ({ value: f.name, label: f.name })), ...(scenario.data && !dataFiles.some((f) => f.name === scenario.data!.file) ? [{ value: scenario.data.file, label: `${scenario.data.file} (missing)` }] : [])]}
                onChange={(e) => onChange({ ...scenario, data: e.target.value ? { file: e.target.value, mode: scenario.data?.mode ?? 'shared', order: scenario.data?.order ?? 'sequential' } : null })}
              />
            </Field>
            {scenario.data && (
              <div className="flex gap-1.5">
                <Select
                  inputSize="sm"
                  aria-label="Row sharing"
                  className="flex-1"
                  value={scenario.data.mode}
                  options={DATA_MODES.map((m) => ({ value: m, label: m === 'shared' ? 'Shared by all VUs' : 'Each VU its own cursor' }))}
                  onChange={(e) => onChange({ ...scenario, data: { ...scenario.data!, mode: e.target.value as (typeof DATA_MODES)[number] } })}
                />
                <Select
                  inputSize="sm"
                  aria-label="Row order"
                  className="flex-1"
                  value={scenario.data.order}
                  options={DATA_ORDERS.map((o) => ({ value: o, label: o === 'sequential' ? 'In order' : o === 'random' ? 'Random rows' : 'Each row once' }))}
                  onChange={(e) => onChange({ ...scenario, data: { ...scenario.data!, order: e.target.value as (typeof DATA_ORDERS)[number] } })}
                />
              </div>
            )}
          </div>
          <div className="flex flex-col justify-start gap-1 pt-0.5">
            <Toggle
              checked={Boolean(scenario.browser)}
              onChange={(browser) => onChange({ ...scenario, browser: browser || undefined })}
              label="Browser VUs"
              description={`Run page-load steps in headless Chromium and record Web Vitals (up to ${MAX_BROWSER_VUS} VUs). Mix with protocol scenarios for hybrid tests.`}
            />
            {scenario.browser && maxVusOf(ex) > MAX_BROWSER_VUS && <p className="text-xs text-rose-300">Browser scenarios run at most {MAX_BROWSER_VUS} VUs; this one uses {maxVusOf(ex)}.</p>}
          </div>
        </section>

        <section className="flex flex-col gap-2 border-t border-zinc-800/70 pt-4">
          <div className="flex items-baseline justify-between gap-2">
            <h4 className="text-[13px] font-semibold text-zinc-100">Flow</h4>
            <span className="text-xs text-zinc-500">Each iteration runs these steps in order.</span>
          </div>
          <FlowEditor steps={scenario.flow} onChange={(flow) => onChange({ ...scenario, flow })} browser={Boolean(scenario.browser)} />
        </section>
      </div>
    </Card>
  );
}

/** Keeps the load level when switching executor types. */
function switchExecutor(ex: ExecutorConfig, type: ExecutorType): ExecutorConfig {
  if (ex.type === type) return ex;
  const vus = Math.max(1, maxVusOf(ex));
  const rate = Math.max(1, Math.round(peakArrivalRate(ex) ?? vus));
  const duration = Math.max(10, ex.duration ?? (ex.stages?.length ? ex.stages.reduce((n, s) => n + s.duration, 0) : 60));
  const keep = { ...(ex.startTime ? { startTime: ex.startTime } : {}), ...(ex.gracefulStop !== undefined ? { gracefulStop: ex.gracefulStop } : {}) };
  switch (type) {
    case 'constant-vus':
      return { type, vus, duration, ...keep };
    case 'ramping-vus':
      return { type, startVUs: 0, stages: [{ duration: Math.round(duration / 4), target: vus }, { duration: Math.round(duration / 2), target: vus }, { duration: Math.round(duration / 4), target: 0 }], ...keep };
    case 'constant-arrival-rate':
      return { type, rate, timeUnit: 1, duration, preAllocatedVUs: Math.max(1, Math.ceil(rate / 2)), maxVUs: Math.max(10, rate * 2), ...keep };
    case 'ramping-arrival-rate':
      return { type, startRate: 0, timeUnit: 1, stages: [{ duration: Math.round(duration / 2), target: rate }, { duration: Math.round(duration / 2), target: rate }], preAllocatedVUs: Math.max(1, Math.ceil(rate / 2)), maxVUs: Math.max(10, rate * 2), ...keep };
    case 'per-vu-iterations':
      return { type, vus, iterations: 10, maxDuration: DEFAULT_MAX_DURATION, ...keep };
    case 'shared-iterations':
      return { type, vus, iterations: vus * 10, maxDuration: DEFAULT_MAX_DURATION, ...keep };
  }
}

function ExecutorFields({ ex, set }: { ex: ExecutorConfig; set: (patch: Partial<ExecutorConfig>) => void }) {
  const open = EXECUTOR_META[ex.type].model === 'open';
  const unit = ex.timeUnit ?? 1;
  const per = unit === 1 ? '/s' : `per ${formatDuration(unit)}`;
  return (
    <div className="flex flex-col gap-3">
      <FormGrid cols={3}>
        {(ex.type === 'constant-vus' || ex.type === 'per-vu-iterations' || ex.type === 'shared-iterations') && (
          <Field label="Virtual users">
            <NumberInput value={ex.vus ?? null} onChange={(v) => set({ vus: v ?? undefined })} min={1} suffix="VUs" />
          </Field>
        )}
        {(ex.type === 'constant-vus' || ex.type === 'constant-arrival-rate') && (
          <Field label="Duration">
            <DurationInput value={ex.duration} onChange={(duration) => set({ duration })} />
          </Field>
        )}
        {ex.type === 'ramping-vus' && (
          <Field label="Start VUs">
            <NumberInput value={ex.startVUs ?? null} onChange={(v) => set({ startVUs: v ?? undefined })} min={0} placeholder="0" suffix="VUs" />
          </Field>
        )}
        {ex.type === 'constant-arrival-rate' && (
          <Field label="Rate" hint="Iterations started per time unit, however slow responses get.">
            <NumberInput value={ex.rate ?? null} onChange={(v) => set({ rate: v ?? undefined })} min={0.1} step={1} suffix={per} />
          </Field>
        )}
        {ex.type === 'ramping-arrival-rate' && (
          <Field label="Start rate">
            <NumberInput value={ex.startRate ?? null} onChange={(v) => set({ startRate: v ?? undefined })} min={0} placeholder="0" suffix={per} />
          </Field>
        )}
        {(ex.type === 'per-vu-iterations' || ex.type === 'shared-iterations') && (
          <>
            <Field label={ex.type === 'per-vu-iterations' ? 'Iterations per VU' : 'Iterations in total'}>
              <NumberInput value={ex.iterations ?? null} onChange={(v) => set({ iterations: v ?? undefined })} min={1} />
            </Field>
            <Field label="Max duration" hint="Stops early if the iterations take longer.">
              <DurationInput value={ex.maxDuration} onChange={(maxDuration) => set({ maxDuration })} placeholder={formatDuration(DEFAULT_MAX_DURATION)} />
            </Field>
          </>
        )}
      </FormGrid>
      {(ex.type === 'ramping-vus' || ex.type === 'ramping-arrival-rate') && (
        <Field label="Stages" hint={ex.type === 'ramping-vus' ? 'Ramps linearly to each target VU count.' : `Ramps linearly to each target rate (${per}).`}>
          <StagesEditor stages={ex.stages ?? []} onChange={(stages) => set({ stages })} unit={ex.type === 'ramping-vus' ? 'VUs' : per} />
        </Field>
      )}
      {open && (
        <FormGrid cols={3}>
          <Field label="Pre-allocated VUs" hint="Created up front so the rate never waits on new VUs.">
            <NumberInput value={ex.preAllocatedVUs ?? null} onChange={(v) => set({ preAllocatedVUs: v ?? undefined })} min={1} suffix="VUs" />
          </Field>
          <Field label="Max VUs" hint="Grows to this when responses slow down; beyond it iterations are dropped.">
            <NumberInput value={ex.maxVUs ?? null} onChange={(v) => set({ maxVUs: v ?? undefined })} min={1} placeholder={String(ex.preAllocatedVUs ?? 1)} suffix="VUs" />
          </Field>
          <Field label="Time unit">
            <DurationInput value={ex.timeUnit} onChange={(timeUnit) => set({ timeUnit })} placeholder="1s" />
          </Field>
        </FormGrid>
      )}
      <details className="group">
        <summary className="w-fit cursor-pointer text-xs text-zinc-500 select-none hover:text-zinc-300">Timing options</summary>
        <FormGrid cols={3} className="mt-3">
          <Field label="Start after" hint="Delay from the start of the run.">
            <DurationInput value={ex.startTime} onChange={(startTime) => set({ startTime })} placeholder="0s" />
          </Field>
          <Field label="Graceful stop" hint="Time in-flight iterations get to finish at the end.">
            <DurationInput value={ex.gracefulStop} onChange={(gracefulStop) => set({ gracefulStop })} placeholder={formatDuration(DEFAULT_GRACEFUL_STOP)} />
          </Field>
          {ex.type === 'ramping-vus' && (
            <Field label="Graceful ramp-down" hint="Time an iteration gets to finish when its VU is ramped down.">
              <DurationInput value={ex.gracefulRampDown} onChange={(gracefulRampDown) => set({ gracefulRampDown })} placeholder={formatDuration(DEFAULT_GRACEFUL_STOP)} />
            </Field>
          )}
        </FormGrid>
      </details>
    </div>
  );
}

function StagesEditor({ stages, onChange, unit }: { stages: Stage[]; onChange: (s: Stage[]) => void; unit: string }) {
  let at = 0;
  return (
    <div className="flex flex-col gap-1.5">
      {stages.map((s, i) => {
        const from = at;
        at += s.duration;
        return (
          <div key={i} className="flex items-center gap-1.5" data-testid="stage">
            <span className="w-14 shrink-0 text-right text-[11px] text-zinc-600 tabular" title="Stage start">
              {formatDuration(from)}
            </span>
            <span className="text-xs text-zinc-500">ramp over</span>
            <div className="w-28">
              <DurationInput value={s.duration} onChange={(d) => onChange(stages.map((x, j) => (j === i ? { ...x, duration: d ?? 0 } : x)))} small />
            </div>
            <span className="text-xs text-zinc-500">to</span>
            <div className="w-36">
              <NumberInput value={s.target} onChange={(v) => onChange(stages.map((x, j) => (j === i ? { ...x, target: v ?? 0 } : x)))} min={0} suffix={unit} inputSize="sm" />
            </div>
            <RemoveButton label="Remove stage" onClick={() => onChange(stages.filter((_, j) => j !== i))} />
          </div>
        );
      })}
      <AddLink onClick={() => onChange([...stages, { duration: 60, target: stages[stages.length - 1]?.target ?? 10 }])}>Add stage</AddLink>
    </div>
  );
}

/** Seconds, typed the k6 way ("90s", "5m", "1h30m"); keeps the text while it is being edited. */
export function DurationInput({ value, onChange, placeholder, small }: { value: number | undefined; onChange: (v: number | undefined) => void; placeholder?: string; small?: boolean }) {
  const [text, setText] = useState(value === undefined ? '' : formatDuration(value));
  useEffect(() => {
    const parsed = text.trim() ? parseDuration(text) : undefined;
    if (parsed !== value && !(value === undefined && !text.trim())) setText(value === undefined ? '' : formatDuration(value));
    // Only react to outside changes of the value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const parsed = text.trim() ? parseDuration(text) : undefined;
  const invalid = parsed !== undefined && !Number.isFinite(parsed);
  return (
    <Input
      mono
      inputSize={small ? 'sm' : 'md'}
      value={text}
      placeholder={placeholder ?? '1m'}
      aria-invalid={invalid}
      className={clsx(invalid && 'border-rose-500/60 focus:border-rose-500')}
      onChange={(e) => {
        setText(e.target.value);
        const v = e.target.value.trim() ? parseDuration(e.target.value) : undefined;
        if (v === undefined || Number.isFinite(v)) onChange(v);
      }}
      onBlur={() => {
        if (parsed !== undefined && Number.isFinite(parsed)) setText(formatDuration(parsed));
      }}
    />
  );
}
