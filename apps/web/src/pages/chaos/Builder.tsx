import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  Boxes,
  CircleAlert,
  Cloud,
  CloudLightning,
  Crosshair,
  FlaskConical,
  Hourglass,
  LoaderCircle,
  Network,
  Plus,
  Radar,
  Save,
  Server,
  ShieldCheck,
  Timer,
  Trash2,
  Wand2,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import {
  CHAOS_ENVIRONMENTS,
  DEFAULT_DEFINITION,
  FAULT_CATALOG,
  FAULT_CATEGORIES,
  faultParams,
  faultSpec,
  k8sResource,
  injectSeconds,
  stagesOf,
  type ChaosBlastRadius,
  type ChaosCheck,
  type ChaosDefinition,
  type ChaosDetection,
  type ChaosStep,
  type ChaosTargetDef,
  type ChaosTargetKind,
  type ChaosTargetSelector,
  type FaultCategory,
  type FaultParam,
  type FaultSpec,
  type FaultType,
} from '@shared/chaos';
import { MEASURE_AGGS, QUERY_SOURCES, RANGE_REDUCERS } from '@shared/query';
import { EmptyState, PageHeader, QueryState } from '../../components/data';
import { Checkbox, Field, FormGrid, FormSection, Input, KeyValueEditor, MultiSelect, NumberInput, SearchInput, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { browserTimezone, timezones } from '../../lib/format';
import { useAction, useChannels, useDebounced, useDocumentTitle, useMonitors, useServices, useSlos } from '../../lib/hooks';
import { chaosApi, useExperiment, useTargetOptions, type ExperimentDetail, type ExperimentInput, type TargetOptions } from './api';
import { formatSec, newId, RiskBadge } from './common';

// ---------------------------------------------------------------- target kinds

export const KIND_META: Record<ChaosTargetKind, { label: string; icon: LucideIcon; description: string }> = {
  host: { label: 'Runner hosts', icon: Server, description: 'Machines that run a private location' },
  proxy: { label: 'Proxy routes', icon: Network, description: 'Traffic through a fault-injection proxy route' },
  kubernetes: { label: 'Kubernetes', icon: Boxes, description: 'Pods or deployments by label selector' },
  aws: { label: 'EC2 instances', icon: Cloud, description: 'Instances by tag in one region' },
  aws_fis: { label: 'AWS FIS template', icon: CloudLightning, description: 'An AWS Fault Injection Service template' },
};

function blankSelector(kind: ChaosTargetKind, opts: TargetOptions | undefined, fault?: FaultType): ChaosTargetSelector {
  switch (kind) {
    case 'host': {
      const builtin = opts?.locations.find((l) => l.builtin);
      return { kind, locationIds: builtin ? [builtin.id] : [] };
    }
    case 'proxy':
      return { kind, routeIds: opts?.routes[0] ? [opts.routes[0].id] : [] };
    case 'kubernetes': {
      const c = opts?.clusters[0];
      return { kind, clusterId: c?.id ?? '', namespace: c?.namespaces[0] ?? '', resource: fault ? k8sResource(fault) : 'pods', selector: '' };
    }
    case 'aws':
      return { kind, accountId: opts?.awsAccounts[0]?.id ?? '', region: 'us-east-1', tags: {} };
    case 'aws_fis':
      return { kind, accountId: opts?.awsAccounts[0]?.id ?? '', region: 'us-east-1', templateId: '' };
  }
}

/** What a target still needs before it can be used; null when it is complete. */
function missingFrom(s: ChaosTargetSelector): string | null {
  switch (s.kind) {
    case 'host':
      return s.locationIds.length ? null : 'choose a location';
    case 'proxy':
      return s.routeIds.length ? null : 'choose a proxy route';
    case 'kubernetes':
      if (!s.clusterId) return 'choose a cluster';
      if (!s.namespace) return 'choose a namespace';
      return s.selector.trim() || s.names?.length ? null : 'enter a label selector';
    case 'aws':
      if (!s.accountId) return 'choose an AWS account';
      if (!s.region) return 'choose a region';
      return Object.keys(s.tags).length ? null : 'add at least one tag';
    case 'aws_fis':
      if (!s.accountId) return 'choose an AWS account';
      if (!s.region) return 'choose a region';
      return s.templateId.trim() ? null : 'enter the FIS template id';
  }
}

/** Whether a fault can act on a target. */
const accepts = (spec: FaultSpec, s: ChaosTargetSelector) => s.kind === spec.target && (s.kind !== 'kubernetes' || s.resource === k8sResource(spec.type));

/** What a fault acts on, in words. */
const targetWords = (spec: FaultSpec) =>
  spec.target === 'kubernetes' ? `Kubernetes ${k8sResource(spec.type)}` : KIND_META[spec.target].label.toLowerCase();

const targetName = (kind: ChaosTargetKind, fault?: FaultType) => (kind === 'kubernetes' && fault ? `Kubernetes ${k8sResource(fault)}` : KIND_META[kind].label);

// ---------------------------------------------------------------- templates

interface Template {
  name: string;
  description: string;
  icon: LucideIcon;
  kind: ChaosTargetKind;
  fault: FaultType;
  durationSec: number;
  params?: Record<string, unknown>;
}

const TEMPLATES: Template[] = [
  { name: 'Slow dependency', description: '+300 ms on a proxy route for 2 minutes', icon: Timer, kind: 'proxy', fault: 'http_latency', durationSec: 120, params: { latencyMs: 300 } },
  { name: 'Failing dependency', description: '50% HTTP 503 through a proxy route', icon: CircleAlert, kind: 'proxy', fault: 'http_error', durationSec: 120 },
  { name: 'Kill a pod', description: 'Delete one pod; its controller should replace it', icon: Boxes, kind: 'kubernetes', fault: 'k8s_pod_delete', durationSec: 180 },
  { name: 'CPU pressure', description: 'Burn CPU on a runner host for 2 minutes', icon: Server, kind: 'host', fault: 'cpu_stress', durationSec: 120 },
];

function applyTemplate(t: Template, form: ExperimentInput, opts: TargetOptions | undefined): ExperimentInput {
  const target: ChaosTargetDef = { id: newId('t'), name: targetName(t.kind, t.fault), selector: blankSelector(t.kind, opts, t.fault) };
  const step: ChaosStep = { id: newId('s'), kind: 'fault', fault: t.fault, targetId: target.id, durationSec: t.durationSec, params: faultParams(t.fault, t.params) };
  return {
    ...form,
    name: form.name || t.name,
    definition: { ...form.definition, targets: [...form.definition.targets, target], steps: [...form.definition.steps, step] },
  };
}

// ---------------------------------------------------------------- page

const blank = (): ExperimentInput => ({
  name: '',
  hypothesis: '',
  serviceId: null,
  team: '',
  environment: 'staging',
  tags: [],
  definition: structuredClone(DEFAULT_DEFINITION),
  channelIds: [],
  scheduleCron: null,
  scheduleTimezone: browserTimezone(),
  scheduleEnabled: false,
});

const fromExperiment = (e: ExperimentDetail): ExperimentInput => ({
  name: e.name,
  hypothesis: e.hypothesis,
  serviceId: e.serviceId,
  team: e.team,
  environment: e.environment,
  tags: e.tags,
  definition: structuredClone(e.definition),
  channelIds: e.channelIds,
  scheduleCron: e.scheduleCron,
  scheduleTimezone: e.scheduleTimezone,
  scheduleEnabled: e.scheduleEnabled,
});

export function ExperimentBuilder() {
  const { id } = useParams();
  const existing = useExperiment(id);
  const canEdit = useCan('responder');
  useDocumentTitle(id ? 'Edit experiment' : 'New experiment');
  if (!canEdit) return <EmptyState icon={<FlaskConical />} title="Responders design experiments" description="Ask an admin for the responder role to create or change chaos experiments." />;
  if (!id) return <BuilderForm />;
  return <QueryState query={existing}>{(e) => <BuilderForm key={`${e.id}:${e.version}`} initial={e} />}</QueryState>;
}

function BuilderForm({ initial }: { initial?: ExperimentDetail }) {
  const navigate = useNavigate();
  const opts = useTargetOptions();
  const [form, setForm] = useState<ExperimentInput>(() => (initial ? fromExperiment(initial) : blank()));
  const [picker, setPicker] = useState(false);
  const def = form.definition;
  const setDef = (patch: Partial<ChaosDefinition>) => setForm((f) => ({ ...f, definition: { ...f.definition, ...patch } }));

  const problems = useMemo(() => {
    const out: string[] = [];
    if (!form.name.trim()) out.push('Give the experiment a name.');
    if (!def.steps.some((s) => s.kind === 'fault')) out.push('Add at least one fault.');
    for (const s of def.steps) {
      if (s.kind !== 'fault') continue;
      const t = def.targets.find((x) => x.id === s.targetId);
      const spec = faultSpec(s.fault);
      if (!t) out.push(`“${spec?.name ?? s.fault}” needs a target.`);
      else if (spec && !accepts(spec, t.selector)) out.push(`“${spec.name}” acts on ${targetWords(spec)}. Choose another target for it.`);
    }
    for (const t of def.targets) {
      const missing = missingFrom(t.selector);
      if (missing) out.push(`Target “${t.name || KIND_META[t.selector.kind].label}”: ${missing}.`);
    }
    for (const c of def.checks) {
      if (c.kind === 'monitor' && !c.monitorId) out.push('Choose a monitor for the guardrail.');
      if (c.kind === 'slo' && !c.sloId) out.push('Choose an SLO for the guardrail.');
      if (c.kind === 'metric' && !c.query.query.trim()) out.push('Write the query of the metric guardrail.');
    }
    for (const d of def.detections) {
      if (d.kind === 'monitor' ? !d.monitorId : !d.serviceId) out.push(`Choose the ${d.kind === 'monitor' ? 'monitor' : 'service'} that should notice.`);
    }
    if (form.scheduleEnabled && !form.scheduleCron?.trim()) out.push('Enter a cron expression or turn the schedule off.');
    return out;
  }, [form, def]);

  const save = useAction(
    async (andDryRun: boolean) => {
      const body: ExperimentInput = { ...form, scheduleCron: form.scheduleCron?.trim() || null };
      const e = initial ? await chaosApi.updateExperiment(initial.id, body) : await chaosApi.createExperiment(body);
      return { e, andDryRun };
    },
    {
      invalidate: [['chaos']],
      success: initial ? 'Experiment saved' : 'Experiment created',
      onSuccess: ({ e, andDryRun }) => navigate(`/chaos/experiments/${e.id}${andDryRun ? '?dryrun=1' : ''}`),
    },
  );

  const addFault = (spec: FaultSpec) => {
    let targets = def.targets;
    let target = targets.find((t) => accepts(spec, t.selector));
    if (!target) {
      target = { id: newId('t'), name: targetName(spec.target, spec.type), selector: blankSelector(spec.target, opts.data, spec.type) };
      targets = [...targets, target];
    }
    const step: ChaosStep = { id: newId('s'), kind: 'fault', fault: spec.type, targetId: target.id, durationSec: spec.oneShot ? 180 : 120, params: faultParams(spec.type) };
    setDef({ targets, steps: [...def.steps, step] });
    setPicker(false);
  };

  // "Use this fault" in the fault library links here with ?fault=<type>.
  const [params, setParams] = useSearchParams();
  const preset = initial ? null : params.get('fault');
  const presetDone = useRef(false);
  useEffect(() => {
    if (!preset || opts.isLoading || presetDone.current) return;
    presetDone.current = true;
    const spec = faultSpec(preset as FaultType);
    if (spec) addFault(spec);
    setParams(
      (p) => {
        p.delete('fault');
        return p;
      },
      { replace: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, opts.isLoading]);

  return (
    <div className="pb-24">
      <PageHeader
        title={initial ? `Edit ${initial.name}` : 'New chaos experiment'}
        description="State what should hold, choose where and how to break things, then tell Opsvorn which alerts must fire."
        icon={<FlaskConical />}
        back={initial ? { to: `/chaos/experiments/${initial.id}`, label: initial.name } : { to: '/chaos', label: 'Chaos experiments' }}
      />
      {initial?.approvedVersion === initial?.version && initial?.approvedVersion != null && (
        <div className="mb-5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          Version {initial.version} is approved. Saving changes creates version {initial.version + 1}, which needs a new approval before it can run in{' '}
          {initial.approvalRequired ? initial.environment : 'approval environments'}.
        </div>
      )}

      {!initial && def.steps.length === 0 && (
        <div className="mb-6">
          <div className="mb-2 text-xs font-medium text-zinc-400">Start from a template</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {TEMPLATES.map((t) => (
              <button
                key={t.name}
                type="button"
                onClick={() => setForm((f) => applyTemplate(t, f, opts.data))}
                className="group flex cursor-pointer items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-zinc-900/80"
              >
                <t.icon className="mt-0.5 size-4 shrink-0 text-zinc-500 group-hover:text-accent-300" />
                <span>
                  <span className="block text-[13px] font-medium text-zinc-100">{t.name}</span>
                  <span className="mt-0.5 block text-xs text-zinc-500">{t.description}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      <Card className="p-5">
        <FormSection title="Hypothesis" description="What you believe stays true while the fault is active. Runs are judged against it.">
          <Field label="Name" required>
            <Input value={form.name} maxLength={200} placeholder="Checkout survives +300 ms on payments" onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus={!initial} />
          </Field>
          <Field label="Hypothesis" hint="Example: “When payments slows down by 300 ms, checkout p95 stays under 1 s and the latency monitor pages within 2 minutes.”">
            <Textarea rows={3} value={form.hypothesis} maxLength={4000} onChange={(e) => setForm({ ...form, hypothesis: e.target.value })} />
          </Field>
          <FormGrid>
            <Field label="Service" hint="Scores and fire drills group by service.">
              <ServiceSelect value={form.serviceId} onChange={(serviceId) => setForm({ ...form, serviceId })} />
            </Field>
            <Field label="Team">
              <Input value={form.team} maxLength={100} placeholder="payments" onChange={(e) => setForm({ ...form, team: e.target.value })} />
            </Field>
          </FormGrid>
          <Field label="Environment" hint="Policy decides where chaos may run and where it needs approval.">
            <SegmentedControl value={form.environment} onChange={(environment) => setForm({ ...form, environment })} options={CHAOS_ENVIRONMENTS.map((v) => ({ value: v, label: v }))} />
          </Field>
          <Field label="Tags">
            <TagInput value={form.tags} onChange={(tags) => setForm({ ...form, tags })} />
          </Field>
        </FormSection>

        <FormSection title="Targets" description="What the faults act on. The live preview shows what the selector matches right now and what the blast radius lets through.">
          {def.targets.map((t) => (
            <TargetCard
              key={t.id}
              target={t}
              options={opts.data}
              blastRadius={def.blastRadius}
              usedBy={def.steps.filter((s) => s.kind === 'fault' && s.targetId === t.id).length}
              onChange={(next) => setDef({ targets: def.targets.map((x) => (x.id === t.id ? next : x)) })}
              onRemove={() => setDef({ targets: def.targets.filter((x) => x.id !== t.id) })}
            />
          ))}
          <AddTargetMenu
            onAdd={(kind) => setDef({ targets: [...def.targets, { id: newId('t'), name: KIND_META[kind].label, selector: blankSelector(kind, opts.data) }] })}
            options={opts.data}
          />
        </FormSection>

        <FormSection title="Faults" description="Steps run one after another; a step marked “with previous” starts at the same time as the step before it.">
          {def.steps.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-[13px] text-zinc-500">No faults yet. Pick one from the fault library.</div>
          ) : (
            def.steps.map((s, i) => (
              <StepCard
                key={s.id}
                step={s}
                index={i}
                count={def.steps.length}
                targets={def.targets}
                onChange={(next) => setDef({ steps: def.steps.map((x) => (x.id === s.id ? next : x)) })}
                onRemove={() => setDef({ steps: def.steps.filter((x) => x.id !== s.id) })}
                onMove={(dir) => {
                  const next = [...def.steps];
                  const j = i + dir;
                  [next[i], next[j]] = [next[j]!, next[i]!];
                  setDef({ steps: next });
                }}
              />
            ))
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" icon={<Plus />} onClick={() => setPicker(true)}>
              Add fault
            </Button>
            <Button size="sm" variant="ghost" icon={<Hourglass />} onClick={() => setDef({ steps: [...def.steps, { id: newId('w'), kind: 'wait', durationSec: 30 }] })}>
              Add pause
            </Button>
          </div>
          {def.steps.length > 0 && <PlanStrip def={def} />}
        </FormSection>

        <FormSection title="Guardrails" description="The steady state. Opsvorn evaluates these before injecting, every few seconds during the run and after rollback; a failure halts the run and rolls everything back.">
          <ChecksEditor checks={def.checks} onChange={(checks) => setDef({ checks })} />
          <FormGrid cols={3}>
            <Field label="Evaluate every">
              <NumberInput value={def.guardrailIntervalSec} min={1} max={300} suffix="s" onChange={(v) => setDef({ guardrailIntervalSec: v ?? 5 })} />
            </Field>
            <Field label="Halt on an incident of" hint="Declared on any status page during the run.">
              <Select
                value={def.stop.incidentSeverity ?? ''}
                onChange={(e) => setDef({ stop: { ...def.stop, incidentSeverity: (e.target.value || null) as ChaosDefinition['stop']['incidentSeverity'] } })}
                options={[
                  { value: 'SEV-1', label: 'SEV-1' },
                  { value: 'SEV-2', label: 'SEV-2 or worse' },
                  { value: 'SEV-3', label: 'SEV-3 or worse' },
                  { value: '', label: 'Never' },
                ]}
              />
            </Field>
            <div className="pt-6">
              <Toggle
                checked={def.stop.haltOnCheckFailure}
                onChange={(haltOnCheckFailure) => setDef({ stop: { ...def.stop, haltOnCheckFailure } })}
                label="Halt when a guardrail fails"
                description="Off: record the failure and keep going."
              />
            </div>
          </FormGrid>
        </FormSection>

        <FormSection
          title="Expected detections"
          description="What should notice. A detection that does not fire inside its window becomes a detection gap on the run and lowers the service's resilience score."
        >
          <DetectionsEditor detections={def.detections} onChange={(detections) => setDef({ detections })} defaultServiceId={form.serviceId} />
        </FormSection>

        <FormSection title="Blast radius and timing" description="Hard limits on how much can break. Every target definition is capped by both numbers.">
          <FormGrid cols={4}>
            <Field label="Max targets" hint="Per target definition.">
              <NumberInput value={def.blastRadius.maxTargets} min={1} max={1000} onChange={(v) => setDef({ blastRadius: { ...def.blastRadius, maxTargets: v ?? 1 } })} />
            </Field>
            <Field label="Max share of matches" hint="Of what each selector matches.">
              <NumberInput value={def.blastRadius.maxPercent} min={1} max={100} suffix="%" onChange={(v) => setDef({ blastRadius: { ...def.blastRadius, maxPercent: v ?? 50 } })} />
            </Field>
            <Field label="Observe after faults" hint="Watch for detections and recovery.">
              <NumberInput value={def.observeSec} min={0} max={3600} suffix="s" onChange={(v) => setDef({ observeSec: v ?? 0 })} />
            </Field>
            <Field label="Recovery allowance" hint="Time for guardrails to heal after rollback.">
              <NumberInput value={def.recoverySec} min={0} max={3600} suffix="s" onChange={(v) => setDef({ recoverySec: v ?? 0 })} />
            </Field>
          </FormGrid>
          <WindowEditor value={def.blastRadius.window} onChange={(window) => setDef({ blastRadius: { ...def.blastRadius, window } })} />
        </FormSection>

        <FormSection title="Schedule and notifications" description="Scheduled runs are skipped (not queued) when the policy, the window or the kill switch blocks them.">
          <Toggle checked={form.scheduleEnabled} onChange={(scheduleEnabled) => setForm({ ...form, scheduleEnabled })} label="Run on a schedule" description="Continuous verification: catch regressions in resilience the week they ship." />
          {form.scheduleEnabled && (
            <FormGrid>
              <Field label="Cron" hint="Five fields: minute hour day month weekday. “0 14 * * 2” is Tuesdays at 14:00.">
                <Input mono value={form.scheduleCron ?? ''} placeholder="0 14 * * 2" onChange={(e) => setForm({ ...form, scheduleCron: e.target.value })} />
              </Field>
              <Field label="Timezone">
                <Select value={form.scheduleTimezone} onChange={(e) => setForm({ ...form, scheduleTimezone: e.target.value })} options={timezones().map((z) => ({ value: z, label: z }))} />
              </Field>
            </FormGrid>
          )}
          <Field label="Notify channels" hint="Run started, halted and finished messages (with the verdict and findings).">
            <ChannelSelect value={form.channelIds} onChange={(channelIds) => setForm({ ...form, channelIds })} />
          </Field>
        </FormSection>
      </Card>

      <div data-bottom-bar className="sticky bottom-0 z-20 -mx-1 mt-4 flex flex-wrap items-center gap-3 border-t border-zinc-800 bg-zinc-950/90 px-1 py-3 backdrop-blur">
        <div className="min-w-0 flex-1 text-xs">
          {problems.length ? (
            <span className="text-amber-300">{problems[0]}</span>
          ) : (
            <span className="text-zinc-500">
              {def.steps.filter((s) => s.kind === 'fault').length} fault step{def.steps.filter((s) => s.kind === 'fault').length === 1 ? '' : 's'} · {def.checks.length} guardrail
              {def.checks.length === 1 ? '' : 's'} · {def.detections.length} expected detection{def.detections.length === 1 ? '' : 's'}
            </span>
          )}
        </div>
        <Button variant="ghost" onClick={() => navigate(initial ? `/chaos/experiments/${initial.id}` : '/chaos')}>
          Cancel
        </Button>
        <Button icon={<Save />} disabled={problems.length > 0} loading={save.isPending && save.variables === false} onClick={() => save.mutate(false)}>
          Save
        </Button>
        <Button variant="primary" icon={<Wand2 />} disabled={problems.length > 0} loading={save.isPending && save.variables === true} onClick={() => save.mutate(true)}>
          Save and dry run
        </Button>
      </div>

      <FaultPicker open={picker} onClose={() => setPicker(false)} onPick={addFault} options={opts.data} />
    </div>
  );
}

// ---------------------------------------------------------------- shared selects

function ServiceSelect({ value, onChange, placeholder = 'No service' }: { value: string | null; onChange: (v: string | null) => void; placeholder?: string }) {
  const services = useServices();
  return <Select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} placeholder={placeholder} options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))} />;
}

function ChannelSelect({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const channels = useChannels();
  return (
    <MultiSelect
      value={value}
      onChange={onChange}
      placeholder="No channels"
      emptyText="No notification channels yet"
      options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
    />
  );
}

function MonitorSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const monitors = useMonitors();
  return (
    <MultiSelect
      single
      value={value ? [value] : []}
      onChange={(v) => onChange(v[0] ?? '')}
      placeholder="Choose a monitor"
      emptyText="No monitors yet"
      options={(monitors.data ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.type }))}
    />
  );
}

// ---------------------------------------------------------------- targets

function AddTargetMenu({ onAdd, options }: { onAdd: (kind: ChaosTargetKind) => void; options: TargetOptions | undefined }) {
  const unavailable = (k: ChaosTargetKind): string | null => {
    if (!options) return null;
    if (k === 'proxy' && !options.routes.length) return 'Create a proxy route in Setup first';
    if (k === 'kubernetes' && !options.clusters.length) return 'Connect a cluster in Setup first';
    if ((k === 'aws' || k === 'aws_fis') && !options.cloudApi) return 'Needs the AWS integration';
    if ((k === 'aws' || k === 'aws_fis') && !options.awsAccounts.length) return 'Connect an AWS account first';
    return null;
  };
  return (
    <div className="flex flex-wrap gap-2">
      {(Object.keys(KIND_META) as ChaosTargetKind[]).map((k) => {
        const M = KIND_META[k];
        const why = unavailable(k);
        return (
          <Button key={k} size="sm" variant="secondary" icon={<M.icon />} onClick={() => onAdd(k)} title={why ?? M.description} className={clsx(why && 'opacity-60')}>
            {M.label}
          </Button>
        );
      })}
    </div>
  );
}

function TargetCard({
  target,
  options,
  blastRadius,
  usedBy,
  onChange,
  onRemove,
}: {
  target: ChaosTargetDef;
  options: TargetOptions | undefined;
  blastRadius: ChaosBlastRadius;
  usedBy: number;
  onChange: (t: ChaosTargetDef) => void;
  onRemove: () => void;
}) {
  const s = target.selector;
  const M = KIND_META[s.kind];
  const set = (patch: Record<string, unknown>) => onChange({ ...target, selector: { ...s, ...patch } as ChaosTargetSelector });
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950/40">
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-2">
        <M.icon className="size-4 shrink-0 text-zinc-500" />
        <Input inputSize="sm" value={target.name} maxLength={200} onChange={(e) => onChange({ ...target, name: e.target.value })} className="max-w-xs" aria-label="Target name" />
        <Badge tone="neutral">{M.label}</Badge>
        <span className="flex-1" />
        {usedBy > 0 && <span className="text-xs text-zinc-500">used by {usedBy} step{usedBy === 1 ? '' : 's'}</span>}
        <Button size="xs" variant="ghost" icon={<Trash2 />} onClick={onRemove} aria-label="Remove target" disabled={usedBy > 0} title={usedBy > 0 ? 'Remove the steps that use it first' : 'Remove target'} />
      </div>
      <div className="grid grid-cols-1 gap-4 p-3 lg:grid-cols-[1fr_280px]">
        <div className="flex min-w-0 flex-col gap-3">
          {s.kind === 'host' && (
            <>
              <Field label="Locations" hint={
                  options?.locations.some((l) => l.builtin)
                    ? 'The built-in location is the Opsvorn server itself; host faults there need OPSVORN_CHAOS_ALLOW_LOCAL=1.'
                    : 'Faults run on the machines of these private locations.'
                }>
                <MultiSelect
                  value={s.locationIds}
                  onChange={(locationIds) => set({ locationIds })}
                  placeholder="Choose locations"
                  options={(options?.locations ?? []).map((l) => ({ value: l.id, label: l.name, hint: l.builtin ? 'server' : l.online ? 'online' : 'offline' }))}
                />
              </Field>
              <Field label="Host tags" hint="Only runners whose host carries every tag (optional).">
                <KeyValueEditor value={s.hostTags} onChange={(hostTags) => set({ hostTags })} keyPlaceholder="role" valuePlaceholder="worker" addLabel="Add tag" />
              </Field>
            </>
          )}
          {s.kind === 'proxy' && (
            <Field label="Proxy routes" hint="Point the client at the route's listen address; faults apply to traffic through it.">
              <MultiSelect
                value={s.routeIds}
                onChange={(routeIds) => set({ routeIds })}
                placeholder="Choose routes"
                emptyText="No proxy routes. An admin can add them in Setup."
                options={(options?.routes ?? []).map((r) => ({ value: r.id, label: r.name, hint: `${r.protocol} ${r.listen} → ${r.upstream}${r.enabled ? '' : ' (disabled)'}` }))}
              />
            </Field>
          )}
          {s.kind === 'kubernetes' && (
            <>
              <FormGrid>
                <Field label="Cluster">
                  <Select
                    value={s.clusterId}
                    placeholder="Choose a cluster"
                    onChange={(e) => {
                      const c = options?.clusters.find((x) => x.id === e.target.value);
                      set({ clusterId: e.target.value, namespace: c?.namespaces[0] ?? '' });
                    }}
                    options={(options?.clusters ?? []).map((c) => ({ value: c.id, label: c.name }))}
                  />
                </Field>
                <Field label="Namespace" hint="Only namespaces an admin allowed for this cluster.">
                  <Select
                    value={s.namespace}
                    placeholder="Choose a namespace"
                    onChange={(e) => set({ namespace: e.target.value })}
                    options={(options?.clusters.find((c) => c.id === s.clusterId)?.namespaces ?? []).map((n) => ({ value: n, label: n }))}
                  />
                </Field>
              </FormGrid>
              <FormGrid>
                <Field label="Resource">
                  <SegmentedControl
                    value={s.resource}
                    onChange={(resource) => set({ resource })}
                    options={[
                      { value: 'pods', label: 'Pods' },
                      { value: 'deployments', label: 'Deployments' },
                    ]}
                  />
                </Field>
                <Field label="Label selector" required hint="Kubernetes syntax, e.g. app=payments,tier!=canary. Opsvorn never targets a whole namespace.">
                  <Input mono value={s.selector} placeholder="app=payments" onChange={(e) => set({ selector: e.target.value })} />
                </Field>
              </FormGrid>
            </>
          )}
          {(s.kind === 'aws' || s.kind === 'aws_fis') && (
            <FormGrid>
              <Field label="AWS account">
                <Select value={s.accountId} placeholder="Choose an account" onChange={(e) => set({ accountId: e.target.value })} options={(options?.awsAccounts ?? []).map((a) => ({ value: a.id, label: a.name }))} />
              </Field>
              <Field label="Region">
                <Input mono value={s.region} placeholder="us-east-1" onChange={(e) => set({ region: e.target.value.trim() })} />
              </Field>
            </FormGrid>
          )}
          {s.kind === 'aws' && (
            <Field label="Instance tags" hint="Every tag must match. At least one tag is required, so a typo never selects a whole account.">
              <KeyValueEditor value={s.tags} onChange={(tags) => set({ tags })} keyPlaceholder="service" valuePlaceholder="payments" addLabel="Add tag" />
            </Field>
          )}
          {s.kind === 'aws_fis' && (
            <Field label="Experiment template id">
              <Input mono value={s.templateId} placeholder="EXT1a2b3c4d5e6f7" onChange={(e) => set({ templateId: e.target.value.trim() })} />
            </Field>
          )}
          {(s.kind === 'aws' || s.kind === 'aws_fis') && options && !options.cloudApi && (
            <p className="text-xs text-amber-300">This server has no AWS integration bound, so cloud faults can be designed but not run.</p>
          )}
        </div>
        <TargetPreview target={target} blastRadius={blastRadius} />
      </div>
    </div>
  );
}

/** Live count of what the selector matches and what the blast radius lets through. */
function TargetPreview({ target, blastRadius }: { target: ChaosTargetDef; blastRadius: ChaosBlastRadius }) {
  const missing = missingFrom(target.selector);
  const key = useDebounced(JSON.stringify({ selector: target.selector, blastRadius }), 450);
  const q = useQuery({
    queryKey: ['chaos', 'preview', key],
    queryFn: () => {
      const { selector, blastRadius: br } = JSON.parse(key) as { selector: ChaosTargetSelector; blastRadius: ChaosBlastRadius };
      return chaosApi.preview({ id: 'preview', name: 'preview', selector }, br);
    },
    enabled: !missing,
    retry: false,
    staleTime: 15_000,
  });
  return (
    <div className="flex min-h-28 flex-col rounded-lg border border-zinc-800 bg-zinc-900/50 p-3 text-xs">
      <div className="mb-2 flex items-center gap-1.5 font-medium text-zinc-400">
        <Crosshair className="size-3.5" /> Live preview
        {q.isFetching && <LoaderCircle className="ml-auto size-3.5 animate-spin text-zinc-500" />}
      </div>
      {missing ? (
        <p className="text-zinc-500">{missing.charAt(0).toUpperCase() + missing.slice(1)} to see what it matches.</p>
      ) : q.error ? (
        <p className="text-rose-300">{errorMessage(q.error)}</p>
      ) : !q.data ? (
        <p className="text-zinc-500">Resolving…</p>
      ) : (
        <>
          <div className="flex items-baseline gap-3">
            <span>
              <span className="tabular text-xl font-semibold text-zinc-100">{q.data.selected.length}</span>
              <span className="ml-1 text-zinc-500">would be hit</span>
            </span>
            <span className="text-zinc-500">
              of <span className="tabular text-zinc-300">{q.data.matched}</span> matched
            </span>
          </div>
          {q.data.excluded > 0 && <p className="mt-1 text-zinc-500">The blast radius leaves {q.data.excluded} out.</p>}
          {q.data.error && <p className="mt-1 text-rose-300">{q.data.error}</p>}
          {q.data.warnings.map((w) => (
            <p key={w} className="mt-1 text-amber-300">
              {w}
            </p>
          ))}
          {q.data.selected.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1">
              {q.data.selected.slice(0, 8).map((t) => (
                <li key={t.id} className="max-w-full truncate rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300" title={t.label}>
                  {t.label}
                </li>
              ))}
              {q.data.selected.length > 8 && <li className="px-1 text-zinc-500">+{q.data.selected.length - 8} more</li>}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- faults

export function FaultPicker({ open, onClose, onPick, options }: { open: boolean; onClose: () => void; onPick: (f: FaultSpec) => void; options: TargetOptions | undefined }) {
  const [search, setSearch] = useState('');
  const [cat, setCat] = useState<FaultCategory | 'all'>('all');
  const needle = search.trim().toLowerCase();
  const list = FAULT_CATALOG.filter((f) => (cat === 'all' || f.category === cat) && (!needle || `${f.name} ${f.description} ${f.type}`.toLowerCase().includes(needle)));
  const note = (f: FaultSpec): string | null => {
    if (!options) return null;
    if (f.target === 'host' && !options.localHostFaults && !options.locations.some((l) => !l.builtin)) return 'Needs a private location';
    if (f.target === 'proxy' && !options.routes.length) return 'Needs a proxy route (Setup)';
    if (f.target === 'kubernetes' && !options.clusters.length) return 'Needs a cluster (Setup)';
    if ((f.target === 'aws' || f.target === 'aws_fis') && !options.cloudApi) return 'Needs the AWS integration';
    return null;
  };
  return (
    <Modal open={open} onClose={onClose} title="Fault library" description="Faults end after their duration and are rolled back, even after a crash. Each one says how it is undone." size="xl" icon={<FlaskConical />}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search faults…" className="sm:w-60" autoFocus />
        <SegmentedControl
          size="sm"
          value={cat}
          onChange={setCat}
          options={[{ value: 'all' as const, label: 'All' }, ...(Object.keys(FAULT_CATEGORIES) as FaultCategory[]).map((c) => ({ value: c, label: FAULT_CATEGORIES[c].label }))]}
        />
      </div>
      <div className="grid max-h-[60vh] grid-cols-1 gap-2 overflow-y-auto pr-1 md:grid-cols-2">
        {list.map((f) => {
          const why = note(f);
          const M = KIND_META[f.target];
          return (
            <button
              key={f.type}
              type="button"
              onClick={() => onPick(f)}
              className="group flex cursor-pointer flex-col gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-zinc-900"
            >
              <span className="flex items-center gap-2">
                <M.icon className="size-3.5 text-zinc-500" />
                <span className="text-[13px] font-medium text-zinc-100">{f.name}</span>
                <span className="flex-1" />
                <RiskBadge risk={f.risk} />
              </span>
              <span className="text-xs leading-relaxed text-zinc-400">{f.description}</span>
              <span className="text-[11px] text-zinc-500">Undo: {f.revert}</span>
              {why && <span className="text-[11px] text-amber-300/90">{why}</span>}
            </button>
          );
        })}
        {list.length === 0 && <p className="col-span-full py-8 text-center text-[13px] text-zinc-500">No faults match.</p>}
      </div>
    </Modal>
  );
}

function ParamInput({ param, value, onChange }: { param: FaultParam; value: unknown; onChange: (v: unknown) => void }) {
  switch (param.type) {
    case 'number':
      return <NumberInput inputSize="sm" value={typeof value === 'number' ? value : value === '' || value == null ? null : Number(value)} min={param.min} max={param.max} suffix={param.unit} onChange={(v) => onChange(v)} />;
    case 'enum':
      return <Select inputSize="sm" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} options={(param.options ?? []).map((o) => ({ value: o, label: o }))} />;
    case 'boolean':
      return <Toggle size="sm" checked={Boolean(value)} onChange={onChange} ariaLabel={param.label} />;
    default:
      return <Input inputSize="sm" mono value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />;
  }
}

function StepCard({
  step,
  index,
  count,
  targets,
  onChange,
  onRemove,
  onMove,
}: {
  step: ChaosStep;
  index: number;
  count: number;
  targets: ChaosTargetDef[];
  onChange: (s: ChaosStep) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const spec = step.kind === 'fault' ? faultSpec(step.fault) : undefined;
  const fits = spec ? targets.filter((t) => accepts(spec, t.selector)) : [];
  return (
    <div className={clsx('rounded-xl border bg-zinc-950/40', step.parallel && index > 0 ? 'ml-6 border-zinc-800 border-l-accent-500/50' : 'border-zinc-800')}>
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-2">
        <span className="tabular flex size-5 shrink-0 items-center justify-center rounded bg-zinc-800 text-[11px] font-medium text-zinc-400">{index + 1}</span>
        {step.kind === 'fault' ? <FlaskConical className="size-4 text-zinc-500" /> : <Hourglass className="size-4 text-zinc-500" />}
        <span className="text-[13px] font-medium text-zinc-100">{spec?.name ?? 'Pause'}</span>
        {spec && <RiskBadge risk={spec.risk} />}
        {spec?.oneShot && <Badge tone="slate">one-shot</Badge>}
        <span className="flex-1" />
        <Button size="xs" variant="ghost" icon={<ArrowUp />} disabled={index === 0} onClick={() => onMove(-1)} aria-label="Move up" />
        <Button size="xs" variant="ghost" icon={<ArrowDown />} disabled={index === count - 1} onClick={() => onMove(1)} aria-label="Move down" />
        <Button size="xs" variant="ghost" icon={<Trash2 />} onClick={onRemove} aria-label="Remove step" />
      </div>
      <div className="flex flex-col gap-3 p-3">
        {spec && <p className="text-xs leading-relaxed text-zinc-500">{spec.description}</p>}
        <FormGrid cols={3}>
          {step.kind === 'fault' && spec && (
            <Field label="Target" error={!fits.length ? `Add a target above that selects ${targetWords(spec)}` : undefined}>
              <Select inputSize="sm" value={step.targetId} placeholder="Choose a target" onChange={(e) => onChange({ ...step, targetId: e.target.value })} options={fits.map((t) => ({ value: t.id, label: t.name }))} />
            </Field>
          )}
          <Field label={spec?.oneShot ? 'Watch for' : 'Duration'} hint={spec?.oneShot ? 'Acts once, then Opsvorn watches this long.' : undefined}>
            <NumberInput inputSize="sm" value={step.durationSec} min={1} max={4 * 3600} suffix="s" onChange={(v) => onChange({ ...step, durationSec: v ?? 1 })} />
          </Field>
          <Field label="Label (optional)">
            <Input inputSize="sm" value={step.name ?? ''} maxLength={200} onChange={(e) => onChange({ ...step, name: e.target.value || undefined })} />
          </Field>
        </FormGrid>
        {step.kind === 'fault' && spec && spec.params.length > 0 && (
          <FormGrid cols={4}>
            {spec.params.map((p) => (
              <Field key={p.key} label={p.label} hint={p.help} required={p.required}>
                <ParamInput param={p} value={step.params[p.key]} onChange={(v) => onChange({ ...step, params: { ...step.params, [p.key]: v } })} />
              </Field>
            ))}
          </FormGrid>
        )}
        {index > 0 && <Checkbox checked={Boolean(step.parallel)} onChange={(parallel) => onChange({ ...step, parallel: parallel || undefined })} label="Start together with the previous step" />}
      </div>
    </div>
  );
}

/** Proportional timeline of stages, observe and recovery. */
function PlanStrip({ def }: { def: ChaosDefinition }) {
  const stages = stagesOf(def.steps);
  const inject = injectSeconds(def.steps);
  const detect = Math.max(0, ...def.detections.map((d) => d.withinSec));
  const observe = Math.max(def.observeSec, detect - inject);
  const total = Math.max(1, inject + observe + def.recoverySec);
  const blocks: Array<{ key: string; label: ReactNode; sec: number; cls: string }> = [
    ...stages.map((st, i) => ({
      key: `s${i}`,
      label: st.map((s) => s.name || (s.kind === 'fault' ? (faultSpec(s.fault)?.name ?? s.fault) : 'Pause')).join(' + '),
      sec: Math.max(0, ...st.map((s) => s.durationSec)),
      cls: st.some((s) => s.kind === 'fault') ? 'bg-orange-500/20 text-orange-200 border-orange-500/30' : 'bg-zinc-800 text-zinc-400 border-zinc-700',
    })),
    { key: 'obs', label: 'Observe', sec: observe, cls: 'bg-sky-500/15 text-sky-200 border-sky-500/25' },
    { key: 'rec', label: 'Recovery', sec: def.recoverySec, cls: 'bg-emerald-500/10 text-emerald-200 border-emerald-500/25' },
  ].filter((b) => b.sec > 0);
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between text-xs text-zinc-500">
        <span>Plan</span>
        <span className="tabular">up to {formatSec(total)}</span>
      </div>
      <div className="flex h-9 w-full gap-0.5 overflow-hidden rounded-md">
        {blocks.map((b) => (
          <div key={b.key} className={clsx('flex min-w-6 items-center overflow-hidden rounded-sm border px-1.5 text-[11px] whitespace-nowrap', b.cls)} style={{ flexGrow: b.sec, flexBasis: 0 }} title={`${typeof b.label === 'string' ? b.label : ''} · ${formatSec(b.sec)}`}>
            <span className="truncate">{b.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- guardrails

function ChecksEditor({ checks, onChange }: { checks: ChaosCheck[]; onChange: (c: ChaosCheck[]) => void }) {
  const slos = useSlos();
  const set = (id: string, patch: Record<string, unknown>) => onChange(checks.map((c) => (c.id === id ? ({ ...c, ...patch } as ChaosCheck) : c)));
  return (
    <div className="flex flex-col gap-2">
      {checks.map((c) => (
        <div key={c.id} className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950/40 p-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-emerald-400/80" />
            <span className="text-[13px] font-medium text-zinc-200">{c.kind === 'monitor' ? 'Monitor stays up' : c.kind === 'slo' ? 'SLO burn rate stays low' : 'Metric stays healthy'}</span>
            <span className="flex-1" />
            <Button size="xs" variant="ghost" icon={<Trash2 />} onClick={() => onChange(checks.filter((x) => x.id !== c.id))} aria-label="Remove guardrail" />
          </div>
          {c.kind === 'monitor' && (
            <FormGrid cols={3}>
              <Field label="Monitor" className="sm:col-span-2">
                <MonitorSelect value={c.monitorId} onChange={(monitorId) => set(c.id, { monitorId })} />
              </Field>
              <Field label="Fail after" hint="Consecutive bad evaluations.">
                <NumberInput inputSize="sm" value={c.failAfter ?? 1} min={1} max={20} onChange={(v) => set(c.id, { failAfter: v ?? 1 })} />
              </Field>
              <Toggle size="sm" checked={Boolean(c.failOnDegraded)} onChange={(failOnDegraded) => set(c.id, { failOnDegraded })} label="Degraded counts as a failure" />
            </FormGrid>
          )}
          {c.kind === 'slo' && (
            <FormGrid cols={4}>
              <Field label="SLO" className="sm:col-span-2">
                <Select inputSize="sm" value={c.sloId} placeholder="Choose an SLO" onChange={(e) => set(c.id, { sloId: e.target.value })} options={(slos.data ?? []).map((s) => ({ value: s.id, label: s.name }))} />
              </Field>
              <Field label="Max burn rate" hint="14.4 burns a 30-day budget in 2 days.">
                <NumberInput inputSize="sm" value={c.maxBurnRate} min={0.1} step={0.1} suffix="×" onChange={(v) => set(c.id, { maxBurnRate: v ?? 1 })} />
              </Field>
              <Field label="Window">
                <SegmentedControl
                  size="sm"
                  value={c.window ?? '5m'}
                  onChange={(window) => set(c.id, { window })}
                  options={[
                    { value: '5m', label: '5m' },
                    { value: '1h', label: '1h' },
                  ]}
                />
              </Field>
            </FormGrid>
          )}
          {c.kind === 'metric' && (
            <>
              <FormGrid cols={4}>
                <Field label="Name" className="sm:col-span-2">
                  <Input inputSize="sm" value={c.name} placeholder="Checkout p95" onChange={(e) => set(c.id, { name: e.target.value })} />
                </Field>
                <Field label="Source">
                  <Select
                    inputSize="sm"
                    value={c.query.source}
                    onChange={(e) => set(c.id, { query: { ...c.query, source: e.target.value, measure: e.target.value === 'metrics' ? undefined : (c.query.measure ?? { agg: 'count' }) } })}
                    options={QUERY_SOURCES.map((s) => ({ value: s, label: s }))}
                  />
                </Field>
                {c.query.source !== 'metrics' && (
                  <Field label="Measure">
                    <Select
                      inputSize="sm"
                      value={c.query.measure?.agg ?? 'count'}
                      onChange={(e) => set(c.id, { query: { ...c.query, measure: { ...c.query.measure, agg: e.target.value } } })}
                      options={MEASURE_AGGS.map((a) => ({ value: a, label: a }))}
                    />
                  </Field>
                )}
              </FormGrid>
              <Field label={c.query.source === 'metrics' ? 'Metric expression' : 'Search'} hint={c.query.source === 'metrics' ? 'avg:http.server.duration{service:checkout}' : 'service:checkout status:error'}>
                <Input inputSize="sm" mono value={c.query.query} onChange={(e) => set(c.id, { query: { ...c.query, query: e.target.value } })} />
              </Field>
              {c.query.source !== 'metrics' && c.query.measure && !['count', 'error_rate'].includes(c.query.measure.agg) && (
                <Field label="Field">
                  <Input inputSize="sm" mono value={c.query.measure.field ?? ''} placeholder="@duration" onChange={(e) => set(c.id, { query: { ...c.query, measure: { ...c.query.measure!, field: e.target.value } } })} />
                </Field>
              )}
              <FormGrid cols={4}>
                <Field label="Reduce with">
                  <Select inputSize="sm" value={c.reducer} onChange={(e) => set(c.id, { reducer: e.target.value })} options={RANGE_REDUCERS.map((r) => ({ value: r, label: r === 'overall' ? 'overall value' : r }))} />
                </Field>
                <Field label="Over the last">
                  <NumberInput inputSize="sm" value={c.windowSec} min={10} max={3600} suffix="s" onChange={(v) => set(c.id, { windowSec: v ?? 60 })} />
                </Field>
                <Field label="Healthy while">
                  <SegmentedControl
                    size="sm"
                    value={c.op}
                    onChange={(op) => set(c.id, { op })}
                    options={[
                      { value: 'below', label: 'below' },
                      { value: 'above', label: 'above' },
                    ]}
                  />
                </Field>
                <Field label="Threshold">
                  <NumberInput inputSize="sm" value={c.threshold} onChange={(v) => set(c.id, { threshold: v ?? 0 })} />
                </Field>
              </FormGrid>
              <Field label="When there is no data">
                <SegmentedControl
                  size="sm"
                  value={c.noData ?? 'ok'}
                  onChange={(noData) => set(c.id, { noData })}
                  options={[
                    { value: 'ok', label: 'treat as healthy' },
                    { value: 'fail', label: 'treat as failing' },
                  ]}
                />
              </Field>
            </>
          )}
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" icon={<Plus />} onClick={() => onChange([...checks, { id: newId('c'), kind: 'monitor', monitorId: '', failAfter: 1 }])}>
          Monitor
        </Button>
        <Button size="sm" icon={<Plus />} onClick={() => onChange([...checks, { id: newId('c'), kind: 'slo', sloId: '', maxBurnRate: 14.4, window: '5m' }])}>
          SLO burn rate
        </Button>
        <Button
          size="sm"
          icon={<Plus />}
          onClick={() =>
            onChange([...checks, { id: newId('c'), kind: 'metric', name: '', query: { source: 'metrics', query: '' }, reducer: 'avg', windowSec: 60, op: 'below', threshold: 0, noData: 'ok' }])
          }
        >
          Metric query
        </Button>
      </div>
      {checks.length === 0 && <p className="text-xs text-amber-300/90">No guardrails: nothing will stop the run early except a person, an incident or the kill switch.</p>}
    </div>
  );
}

// ---------------------------------------------------------------- detections

function DetectionsEditor({ detections, onChange, defaultServiceId }: { detections: ChaosDetection[]; onChange: (d: ChaosDetection[]) => void; defaultServiceId: string | null }) {
  const set = (id: string, patch: Record<string, unknown>) => onChange(detections.map((d) => (d.id === id ? ({ ...d, ...patch } as ChaosDetection) : d)));
  return (
    <div className="flex flex-col gap-2">
      {detections.map((d) => (
        <div key={d.id} className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950/40 p-3">
          <div className="flex items-center gap-2">
            <Radar className="size-4 text-accent-300" />
            <span className="text-[13px] font-medium text-zinc-200">{d.kind === 'monitor' ? 'This monitor should go down' : 'An alert should open on this service'}</span>
            <span className="flex-1" />
            <Button size="xs" variant="ghost" icon={<Trash2 />} onClick={() => onChange(detections.filter((x) => x.id !== d.id))} aria-label="Remove detection" />
          </div>
          <FormGrid cols={3}>
            <Field label={d.kind === 'monitor' ? 'Monitor' : 'Service'}>
              {d.kind === 'monitor' ? (
                <MonitorSelect value={d.monitorId} onChange={(monitorId) => set(d.id, { monitorId })} />
              ) : (
                <ServiceSelect value={d.serviceId || null} placeholder="Choose a service" onChange={(serviceId) => set(d.id, { serviceId: serviceId ?? '' })} />
              )}
            </Field>
            <Field label="Within" hint="From the first fault.">
              <NumberInput inputSize="sm" value={d.withinSec} min={1} max={86400} suffix="s" onChange={(v) => set(d.id, { withinSec: v ?? 120 })} />
            </Field>
            <div className="pt-6">
              <Toggle size="sm" checked={Boolean(d.requirePage)} onChange={(requirePage) => set(d.id, { requirePage })} label="Must page a person" description="Not just alert: a notification must go out." />
            </div>
          </FormGrid>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" icon={<Plus />} onClick={() => onChange([...detections, { id: newId('d'), kind: 'monitor', monitorId: '', withinSec: 120, requirePage: true }])}>
          Monitor fires
        </Button>
        <Button size="sm" icon={<Plus />} onClick={() => onChange([...detections, { id: newId('d'), kind: 'service_alert', serviceId: defaultServiceId ?? '', withinSec: 180, requirePage: true }])}>
          Service alert opens
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- window

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function WindowEditor({ value, onChange }: { value: ChaosBlastRadius['window']; onChange: (w: ChaosBlastRadius['window']) => void }) {
  return (
    <div className="flex flex-col gap-3">
      <Toggle
        checked={Boolean(value)}
        onChange={(on) => onChange(on ? { days: [1, 2, 3, 4, 5], startHour: 10, endHour: 16, timezone: browserTimezone() } : null)}
        label="Only start inside a time window"
        description="For example business hours, when people are around to respond."
      />
      {value && (
        <FormGrid cols={4}>
          <Field label="Days" className="sm:col-span-2">
            <div className="flex gap-1">
              {DAYS.map((d, i) => {
                const on = value.days.includes(i);
                return (
                  <button
                    key={d}
                    type="button"
                    aria-pressed={on}
                    onClick={() => {
                      const days = on ? value.days.filter((x) => x !== i) : [...value.days, i].sort();
                      if (days.length) onChange({ ...value, days });
                    }}
                    className={clsx('h-7 flex-1 cursor-pointer rounded-md border text-xs', on ? 'border-accent-500/50 bg-accent-500/15 text-accent-100' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300')}
                  >
                    {d}
                  </button>
                );
              })}
            </div>
          </Field>
          <Field label="From / to (hour)">
            <div className="flex items-center gap-1.5">
              <NumberInput inputSize="sm" value={value.startHour} min={0} max={23} onChange={(v) => onChange({ ...value, startHour: v ?? 0 })} />
              <span className="text-zinc-600">–</span>
              <NumberInput inputSize="sm" value={value.endHour} min={1} max={24} onChange={(v) => onChange({ ...value, endHour: v ?? 24 })} />
            </div>
          </Field>
          <Field label="Timezone">
            <Select inputSize="sm" value={value.timezone} onChange={(e) => onChange({ ...value, timezone: e.target.value })} options={timezones().map((z) => ({ value: z, label: z }))} />
          </Field>
        </FormGrid>
      )}
    </div>
  );
}
