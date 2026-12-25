// The inspector for the trigger: what starts a run, its filters, and the inputs asked for when
// someone runs the workflow by hand.
import clsx from 'clsx';
import { ArrowDown, ArrowUp, ExternalLink, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  ALERT_SEVERITIES,
  ALERT_TRIGGER_EVENTS,
  emptyDefinition,
  INCIDENT_SEVERITY_LEVELS,
  INCIDENT_TRIGGER_EVENTS,
  INPUT_FIELD_TYPES,
  MONITOR_TRIGGER_STATES,
  WORKFLOW_LIMITS,
  WORKFLOW_TRIGGER_TYPES,
  describeCron,
  type InputField,
  type InputFieldType,
  type ValidationIssue,
  type WorkflowDetail,
  type WorkflowTrigger,
  type WorkflowTriggerType,
} from '@shared/workflows';
import { CopyField } from '../../../components/data';
import { Checkbox, Field, Input, MultiSelect, Select, TagInput } from '../../../components/form';
import { Button } from '../../../components/ui';
import { TRIGGER_META, TriggerIcon } from '../common';
import { useBuilder } from './context';
import { ChipChoice, TemplateInput } from './fields';
import { IssueList, Section } from './StepEditor';

export type TriggerChange = (fn: (t: WorkflowTrigger) => WorkflowTrigger, tag?: string) => void;

const SOURCE_SUGGESTIONS = ['monitor', 'manual', 'api', 'prometheus', 'grafana', 'datadog', 'pagerduty', 'email', 'webhook'];
const CONDITION_TYPES: WorkflowTriggerType[] = ['alert', 'incident', 'monitor', 'webhook'];
const CONDITION_EXAMPLE: Partial<Record<WorkflowTriggerType, string>> = {
  alert: "contains(trigger.alert.summary, 'OOMKilled') or trigger.service.tier == 'tier-1'",
  incident: "trigger.incident.severity in ['SEV-1', 'SEV-2']",
  monitor: "trigger.monitor.type == 'http'",
  webhook: "trigger.body.action == 'deploy_failed'",
};

export function TriggerEditor({ trigger: t, onChange, workflow, issues, readOnly }: { trigger: WorkflowTrigger; onChange: TriggerChange; workflow?: WorkflowDetail; issues: ValidationIssue[]; readOnly: boolean }) {
  const { options } = useBuilder();
  const set = (p: Partial<WorkflowTrigger>, tag?: string) => onChange((x) => ({ ...x, ...p }), tag);
  const list = (v: string[]) => (v.length ? v : undefined);
  const services = (options?.services ?? []).map((s) => ({ value: s.id, label: s.name }));
  const changeType = (type: WorkflowTriggerType) => {
    if (type === t.type) return;
    onChange((x) => ({ ...emptyDefinition(type).trigger, inputs: x.inputs ?? [], ...(CONDITION_TYPES.includes(type) && x.condition ? { condition: x.condition } : {}) }));
  };

  return (
    <div className="flex flex-col gap-5">
      <header className="flex items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-accent-500/15 text-accent-300 ring-1 ring-accent-500/30 ring-inset [&_svg]:size-4">
          <TriggerIcon type={t.type} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">Trigger</div>
          <h2 className="text-sm font-semibold text-zinc-100">When does this workflow run?</h2>
          <p className="mt-0.5 text-xs text-zinc-500">Every workflow can also be run by hand, from its page or from an alert or incident.</p>
        </div>
      </header>

      <IssueList issues={issues} />

      <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-5">
        <div className="grid grid-cols-2 gap-2">
          {WORKFLOW_TRIGGER_TYPES.map((type) => {
            const meta = TRIGGER_META[type];
            const on = t.type === type;
            return (
              <button
                key={type}
                type="button"
                aria-pressed={on}
                onClick={() => changeType(type)}
                className={clsx(
                  'focus-ring flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-left transition-colors',
                  on ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-900/60 hover:border-zinc-700',
                )}
              >
                <span className={clsx('mt-px [&_svg]:size-4', on ? 'text-accent-300' : 'text-zinc-500')}>
                  <TriggerIcon type={type} />
                </span>
                <span className="min-w-0">
                  <span className={clsx('block text-[13px] font-medium', on ? 'text-zinc-50' : 'text-zinc-300')}>{meta.label}</span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-zinc-500">{meta.hint}</span>
                </span>
              </button>
            );
          })}
        </div>

        {t.type === 'alert' && (
          <Section title="Alert filters">
            <Field label="Events">
              <ChipChoice options={ALERT_TRIGGER_EVENTS} value={t.events} onChange={(v) => set({ events: list(v) })} emptyLabel="Created only" />
            </Field>
            <Field label="Severities">
              <ChipChoice options={ALERT_SEVERITIES} value={t.severities} onChange={(v) => set({ severities: list(v) })} emptyLabel="Any severity" />
            </Field>
            <Field label="Services">
              <MultiSelect value={t.serviceIds ?? []} onChange={(v) => set({ serviceIds: list(v) })} options={services} placeholder="Any service" emptyText="No services yet" />
            </Field>
            <Field label="Sources" hint="Where the alert came from, e.g. monitor, api, prometheus, pagerduty.">
              <TagInput value={t.sources ?? []} onChange={(v) => set({ sources: list(v) })} suggestions={SOURCE_SUGGESTIONS} placeholder="Any source" />
            </Field>
            <Field label="Monitor tags" hint="Alerts from monitors with any of these tags.">
              <TagInput value={t.monitorTags ?? []} onChange={(v) => set({ monitorTags: list(v) })} placeholder="Any monitor" />
            </Field>
          </Section>
        )}

        {t.type === 'incident' && (
          <Section title="Incident filters">
            <Field label="Events" hint="Updated fires when the title, severity, state, summary, commander or services change.">
              <ChipChoice options={INCIDENT_TRIGGER_EVENTS} value={t.events} onChange={(v) => set({ events: list(v) })} emptyLabel="Declared only" />
            </Field>
            <Field label="Severities">
              <ChipChoice options={INCIDENT_SEVERITY_LEVELS} value={t.severities} onChange={(v) => set({ severities: list(v) })} emptyLabel="Any severity" />
            </Field>
            <Field label="Services" hint="Incidents affecting any of these services.">
              <MultiSelect value={t.serviceIds ?? []} onChange={(v) => set({ serviceIds: list(v) })} options={services} placeholder="Any service" emptyText="No services yet" />
            </Field>
          </Section>
        )}

        {t.type === 'monitor' && (
          <Section title="Monitor filters">
            <Field label="Changes to">
              <ChipChoice options={MONITOR_TRIGGER_STATES} value={t.states} onChange={(v) => set({ states: list(v) })} emptyLabel="Any change" />
            </Field>
            <Field label="Monitors">
              <MultiSelect
                value={t.monitorIds ?? []}
                onChange={(v) => set({ monitorIds: list(v) })}
                options={(options?.monitors ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.type }))}
                placeholder="Any monitor"
                emptyText="No monitors yet"
              />
            </Field>
            <Field label="Monitor tags">
              <TagInput value={t.monitorTags ?? []} onChange={(v) => set({ monitorTags: list(v) })} placeholder="Any tag" />
            </Field>
            <Field label="Services">
              <MultiSelect value={t.serviceIds ?? []} onChange={(v) => set({ serviceIds: list(v) })} options={services} placeholder="Any service" emptyText="No services yet" />
            </Field>
          </Section>
        )}

        {t.type === 'schedule' && <ScheduleSection t={t} set={set} />}

        {t.type === 'webhook' && <WebhookSection workflow={workflow} />}

        {CONDITION_TYPES.includes(t.type) && (
          <Section title="Only when">
            <Field label="Condition" hint="Optional. An expression over the trigger data; the workflow runs only when it is true.">
              <TemplateInput mode="expression" value={t.condition ?? ''} onChange={(v) => set({ condition: v || undefined }, 'cond')} stepId={null} multiline rows={2} placeholder={CONDITION_EXAMPLE[t.type]} />
            </Field>
          </Section>
        )}

        <InputsEditor inputs={t.inputs ?? []} onChange={(inputs, tag) => set({ inputs }, tag)} manual={t.type === 'manual'} />
      </fieldset>
    </div>
  );
}

// ------------------------------------------------------------------ schedule

const CRON_PRESETS = [
  { label: 'Every 15 min', cron: '*/15 * * * *' },
  { label: 'Hourly', cron: '0 * * * *' },
  { label: 'Daily 09:00', cron: '0 9 * * *' },
  { label: 'Weekdays 09:00', cron: '0 9 * * 1-5' },
  { label: 'Mondays 08:00', cron: '0 8 * * 1' },
  { label: '1st of month', cron: '0 6 1 * *' },
];
function timeZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  try {
    const all = intl.supportedValuesOf?.('timeZone') ?? [];
    return ['UTC', ...all.filter((z) => z !== 'UTC')];
  } catch {
    return ['UTC'];
  }
}

function ScheduleSection({ t, set }: { t: WorkflowTrigger; set: (p: Partial<WorkflowTrigger>, tag?: string) => void }) {
  const zones = useMemo(timeZones, []);
  const plain = describeCron(t.cron);
  return (
    <Section title="Schedule">
      <Field
        label="Cron expression"
        required
        hint={
          <>
            Minute, hour, day of month, month, day of week. {plain ? <span className="text-zinc-300">{plain}.</span> : null} A missed time (the server was down) runs once when it is back.
          </>
        }
      >
        <Input mono value={t.cron ?? ''} onChange={(e) => set({ cron: e.target.value }, 'cron')} placeholder="0 9 * * 1-5" />
      </Field>
      <div className="-mt-1 flex flex-wrap gap-1.5">
        {CRON_PRESETS.map((p) => (
          <button
            key={p.cron}
            type="button"
            onClick={() => set({ cron: p.cron })}
            className={clsx(
              'h-6 cursor-pointer rounded-md border px-2 text-[11px] transition-colors',
              t.cron === p.cron ? 'border-accent-500/60 bg-accent-500/10 text-accent-200' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
            )}
          >
            {p.label}
          </button>
        ))}
      </div>
      <Field label="Time zone">
        <MultiSelect single value={[t.timezone || 'UTC']} onChange={(v) => set({ timezone: v[0] ?? 'UTC' })} options={zones.map((z) => ({ value: z, label: z.replace(/_/g, ' ') }))} placeholder="UTC" />
      </Field>
    </Section>
  );
}

// ------------------------------------------------------------------ webhook

function WebhookSection({ workflow }: { workflow?: WorkflowDetail }) {
  return (
    <Section title="Webhook">
      {workflow?.webhook ? (
        <>
          <CopyField value={workflow.webhook.url} />
          <p className="-mt-1 text-xs leading-relaxed text-zinc-500">
            POST JSON or form data; steps read it as <code className="font-mono text-zinc-300">trigger.body</code>, <code className="font-mono text-zinc-300">trigger.headers</code> and{' '}
            <code className="font-mono text-zinc-300">trigger.query</code>.{' '}
            {workflow.webhook.hasSecret ? 'Requests must be signed (X-Opsvorn-Signature).' : 'Anyone with the URL can start a run until you add a signing secret.'}
          </p>
          <Link to={`/workflows/${workflow.id}`} className="inline-flex items-center gap-1 self-start text-xs font-medium text-accent-300 hover:text-accent-200">
            Rotate the URL or add a signing secret
            <ExternalLink className="size-3" />
          </Link>
        </>
      ) : (
        <p className="rounded-md border border-dashed border-zinc-700 px-3 py-2.5 text-xs leading-relaxed text-zinc-400">
          Save the workflow to get its webhook URL. Requests carry JSON or form data, read in steps as <code className="font-mono text-zinc-300">trigger.body</code>.
        </p>
      )}
    </Section>
  );
}

// ------------------------------------------------------------------ inputs

const TYPE_LABEL: Record<InputFieldType, string> = {
  string: 'Short text',
  text: 'Long text',
  number: 'Number',
  boolean: 'Yes / no',
  select: 'Choice',
  service: 'Service',
  monitor: 'Monitor',
  user: 'Person',
};

const keyFrom = (label: string) =>
  label
    .trim()
    .replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''))
    .replace(/^[^A-Za-z_]+/, '')
    .replace(/^./, (c) => c.toLowerCase())
    .slice(0, 40);

function InputsEditor({ inputs, onChange, manual }: { inputs: InputField[]; onChange: (v: InputField[], tag?: string) => void; manual: boolean }) {
  const [open, setOpen] = useState<number | null>(null);
  const update = (i: number, p: Partial<InputField>, tag?: string) => onChange(inputs.map((f, j) => (j === i ? { ...f, ...p } : f)), tag ? `${tag}${i}` : undefined);
  const move = (i: number, d: -1 | 1) => {
    const next = [...inputs];
    const [f] = next.splice(i, 1);
    next.splice(i + d, 0, f!);
    onChange(next);
    if (open === i) setOpen(i + d);
  };
  const add = () => {
    const taken = new Set(inputs.map((f) => f.key));
    let n = inputs.length + 1;
    while (taken.has(`input${n}`)) n++;
    onChange([...inputs, { key: `input${n}`, label: `Input ${n}`, type: 'string' }]);
    setOpen(inputs.length);
  };
  return (
    <Section
      title="Inputs"
      aside={
        inputs.length < WORKFLOW_LIMITS.maxInputs && (
          <Button size="xs" variant="ghost" onClick={add}>
            <Plus className="size-3.5" />
            Add input
          </Button>
        )
      }
    >
      <p className="-mt-1 text-xs leading-relaxed text-zinc-500">
        {manual ? 'Asked for when someone runs the workflow.' : 'Asked for when someone runs the workflow by hand; automatic runs use the defaults.'} Steps read them as{' '}
        <code className="font-mono text-zinc-300">inputs.&lt;key&gt;</code>.
      </p>
      {inputs.length === 0 && <p className="rounded-md border border-dashed border-zinc-800 px-3 py-3 text-center text-xs text-zinc-500">No inputs</p>}
      <div className="flex flex-col gap-2">
        {inputs.map((f, i) => (
          <div key={i} className={clsx('rounded-lg border bg-zinc-900/60', open === i ? 'border-zinc-700' : 'border-zinc-800')}>
            <div className="flex items-center gap-2 px-3 py-2">
              <button type="button" onClick={() => setOpen(open === i ? null : i)} className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 text-left">
                <span className="truncate text-[13px] font-medium text-zinc-100">{f.label || f.key}</span>
                <code className="truncate font-mono text-[11px] text-zinc-500">{f.key}</code>
                <span className="ml-auto shrink-0 text-[11px] text-zinc-500">
                  {TYPE_LABEL[f.type] ?? f.type}
                  {f.required ? ' · required' : ''}
                </span>
              </button>
              <div className="flex shrink-0 items-center">
                <IconBtn label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                  <ArrowUp className="size-3.5" />
                </IconBtn>
                <IconBtn label="Move down" disabled={i === inputs.length - 1} onClick={() => move(i, 1)}>
                  <ArrowDown className="size-3.5" />
                </IconBtn>
                <IconBtn
                  label="Delete input"
                  onClick={() => {
                    onChange(inputs.filter((_, j) => j !== i));
                    setOpen(null);
                  }}
                >
                  <Trash2 className="size-3.5" />
                </IconBtn>
              </div>
            </div>
            {open === i && <InputFieldForm field={f} onChange={(p, tag) => update(i, p, tag)} />}
          </div>
        ))}
      </div>
    </Section>
  );
}

function IconBtn({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-6 cursor-pointer place-items-center rounded text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-30"
    >
      {children}
    </button>
  );
}

function InputFieldForm({ field: f, onChange }: { field: InputField; onChange: (p: Partial<InputField>, tag?: string) => void }) {
  const [autoKey, setAutoKey] = useState(() => f.key === keyFrom(f.label) || /^input\d+$/.test(f.key));
  const def = f.default;
  return (
    <div className="grid grid-cols-1 gap-3 border-t border-zinc-800 px-3 py-3 sm:grid-cols-2">
      <Field label="Label">
        <Input
          value={f.label}
          onChange={(e) => onChange({ label: e.target.value, ...(autoKey && keyFrom(e.target.value) ? { key: keyFrom(e.target.value) } : {}) }, 'label')}
          placeholder="Namespace"
        />
      </Field>
      <Field label="Key">
        <Input
          mono
          value={f.key}
          onChange={(e) => {
            setAutoKey(false);
            onChange({ key: e.target.value.replace(/[^A-Za-z0-9_]/g, '_') }, 'key');
          }}
          placeholder="namespace"
        />
      </Field>
      <Field label="Type">
        <Select
          value={f.type}
          onChange={(e) => {
            const type = e.target.value as InputFieldType;
            onChange({ type, default: undefined, options: type === 'select' ? (f.options?.length ? f.options : ['option-a', 'option-b']) : undefined });
          }}
          options={INPUT_FIELD_TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] }))}
        />
      </Field>
      <Field label="Default">
        {f.type === 'boolean' ? (
          <Select
            value={def === true ? 'true' : def === false ? 'false' : ''}
            onChange={(e) => onChange({ default: e.target.value === '' ? undefined : e.target.value === 'true' })}
            placeholder="None"
            options={[
              { value: 'true', label: 'Yes' },
              { value: 'false', label: 'No' },
            ]}
          />
        ) : f.type === 'select' ? (
          <Select value={typeof def === 'string' ? def : ''} onChange={(e) => onChange({ default: e.target.value || undefined })} placeholder="None" options={(f.options ?? []).map((o) => ({ value: o, label: o }))} />
        ) : (
          <Input
            type={f.type === 'number' ? 'number' : 'text'}
            value={def === undefined || def === null ? '' : String(def)}
            onChange={(e) => {
              const v = e.target.value;
              onChange({ default: v === '' ? undefined : f.type === 'number' && Number.isFinite(Number(v)) ? Number(v) : v }, 'default');
            }}
            placeholder={f.type === 'service' || f.type === 'monitor' || f.type === 'user' ? 'Id (optional)' : 'None'}
          />
        )}
      </Field>
      {f.type === 'select' && (
        <Field label="Choices" className="sm:col-span-2" hint="Press Enter after each choice.">
          <TagInput value={f.options ?? []} onChange={(v) => onChange({ options: v })} placeholder="Add a choice…" />
        </Field>
      )}
      <Field label="Help text" className="sm:col-span-2">
        <Input value={f.help ?? ''} onChange={(e) => onChange({ help: e.target.value || undefined }, 'help')} placeholder="Shown under the field" />
      </Field>
      <div className="sm:col-span-2">
        <Checkbox checked={!!f.required} onChange={(v) => onChange({ required: v || undefined })} label="Required" />
      </div>
    </div>
  );
}
