import { useMemo, useState } from 'react';
import {
  DEFAULT_WATCH_MINUTES,
  GATE_DEFAULTS,
  GATE_KIND_INFO,
  GATE_KINDS,
  GATE_LIMITS,
  GATE_SEVERITIES,
  GATE_STAGES,
  type GateConfig,
  type GateKind,
  type GateRule,
  type GateRuleInput,
  type GateScope,
  type GateStage,
} from '@shared/quality';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, TagInput, Toggle } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Button } from '../../components/ui';
import { titleCase } from '../../lib/format';
import { useAction, useMonitors } from '../../lib/hooks';
import { useApmEnvs, useApmServices } from '../apm/api';
import { ChoiceCards } from '../correlations/common';
import { Eyebrow } from '../routing/common';
import { useSloList } from '../slos/api';
import { useWorkflows } from '../workflows/api';
import { qualityApi, useCoverageRepos } from './api';
import { ruleSentence } from './common';

export interface RuleDraft extends GateRuleInput {
  id?: string;
}

const NAMES: Record<GateKind, string> = {
  tests: 'No new failing tests',
  coverage: 'New code is tested',
  code_security: 'No serious new vulnerabilities',
  synthetics: 'API and browser tests pass',
  version: 'The new version is as healthy as the last one',
  monitors: 'No monitor is alerting',
  slo: 'Error budget left',
};

const EMPTY_SCOPE: GateScope = { repos: [], branches: [], services: [], envs: [] };

export const ruleName = (kind: GateKind) => NAMES[kind];

export function emptyDraft(kind: GateKind, stage?: GateStage): RuleDraft {
  const stages = GATE_KIND_INFO[kind].stages;
  return {
    name: NAMES[kind],
    enabled: true,
    kind,
    stage: stage && stages.includes(stage) ? stage : stages[0]!,
    config: structuredClone(GATE_DEFAULTS[kind]),
    scope: structuredClone(EMPTY_SCOPE),
    blocking: true,
    onNoData: 'pass',
    watchMinutes: DEFAULT_WATCH_MINUTES,
    workflowId: null,
  };
}

export function draftFromRule(r: GateRule, copy = false): RuleDraft {
  return {
    id: copy ? undefined : r.id,
    name: copy ? `${r.name} (copy)`.slice(0, GATE_LIMITS.name) : r.name,
    enabled: r.enabled,
    kind: r.kind,
    stage: r.stage,
    config: structuredClone(r.config),
    scope: structuredClone(r.scope),
    blocking: r.blocking,
    onNoData: r.onNoData,
    watchMinutes: r.watchMinutes,
    workflowId: r.workflowId,
  };
}

function problem(d: RuleDraft): string | null {
  if (d.kind === 'coverage') {
    const c = d.config as GateConfig['coverage'];
    if (c.minTotal === null && c.maxDrop === null && c.minPatch === null) return 'Set at least one limit for the coverage.';
  }
  if (d.kind === 'code_security' && !(d.config as GateConfig['code_security']).severities.length) return 'Choose at least one severity.';
  if (d.kind === 'version') {
    const c = d.config as GateConfig['version'];
    if (!c.errors && !c.latency) return 'Compare errors, latency or both.';
  }
  return d.name.trim() ? null : 'Give the rule a name.';
}

export function RuleEditor({ initial, onClose }: { initial: RuleDraft; onClose: () => void }) {
  const [d, setD] = useState<RuleDraft>(initial);
  const [touched, setTouched] = useState(false);
  const set = (next: Partial<RuleDraft>) => setD((x) => ({ ...x, ...next }));
  const issue = problem(d);

  const save = useAction(
    () => {
      const { id, ...body } = { ...d, name: d.name.trim() };
      return id ? qualityApi.updateRule(id, body) : qualityApi.createRule(body);
    },
    { invalidate: [['quality']], success: d.id ? 'Rule saved' : 'Rule created', onSuccess: onClose },
  );

  // A name nobody has changed follows the kind.
  const choose = (kind: GateKind, stage: GateStage) => set({ ...(d.name === NAMES[d.kind] ? { name: NAMES[kind] } : {}), stage, ...(kind === d.kind ? {} : { kind, config: structuredClone(GATE_DEFAULTS[kind]) }) });
  const kinds = GATE_KINDS.filter((k) => GATE_KIND_INFO[k].stages.includes(d.stage));

  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={d.id ? `Edit rule: ${initial.name}` : 'New rule'}
      description="A check passes when every rule that applies to it passes."
      footer={
        <>
          {touched && issue && <span className="mr-auto truncate text-xs text-amber-300">{issue}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={save.isPending}
            onClick={() => {
              setTouched(true);
              if (!issue) save.mutate(undefined);
            }}
          >
            {d.id ? 'Save rule' : 'Create rule'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-3">
          <Eyebrow>When to check</Eyebrow>
          <ChoiceCards
            label="When to check"
            value={d.stage}
            onChange={(stage) => choose(GATE_KIND_INFO[d.kind].stages.includes(stage) ? d.kind : GATE_KINDS.find((k) => GATE_KIND_INFO[k].stages.includes(stage))!, stage)}
            options={GATE_STAGES.map((value) => ({
              value,
              label: value === 'build' ? 'Before deploying' : 'After deploying',
              description: value === 'build' ? 'A CI job asks whether this commit may ship.' : 'Opsvorn watches the service for a while after a new version went out.',
            }))}
          />
          <Eyebrow>What to check</Eyebrow>
          <ChoiceCards
            label="What to check"
            value={d.kind}
            onChange={(kind) => choose(kind, d.stage)}
            options={kinds.map((value) => ({ value, label: GATE_KIND_INFO[value].label, description: GATE_KIND_INFO[value].description }))}
          />
        </section>

        <section className="flex flex-col gap-4">
          <Eyebrow>Passes when</Eyebrow>
          <ConfigFields d={d} onChange={(config) => set({ config })} />
          <p className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 px-3 py-2 text-xs text-zinc-400">{issue && d.name.trim() ? issue : ruleSentence(d)}</p>
        </section>

        <ScopeFields d={d} onChange={(scope) => set({ scope })} />

        <section className="flex flex-col gap-4">
          <Eyebrow>When it doesn’t pass</Eyebrow>
          <Toggle
            checked={d.blocking}
            onChange={(blocking) => set({ blocking })}
            label={d.stage === 'build' ? 'Fail the CI job' : 'Mark the deployment as failed'}
            description="Switched off, the rule only shows a warning. Good for trying out a new rule."
          />
          <Field label="When there is nothing to check" hint={d.stage === 'build' ? 'No test results, coverage or scans arrived for the commit.' : 'The service got no traffic, or none of the monitors has a result.'}>
            <SegmentedControl
              size="sm"
              value={d.onNoData}
              onChange={(onNoData) => set({ onNoData })}
              options={[
                { value: 'pass', label: 'Let it pass' },
                { value: 'fail', label: 'Count it as failed' },
              ]}
            />
          </Field>
          {d.stage === 'deployment' && (
            <FormGrid>
              <Field label="Watch for" htmlFor="rule-watch" hint="A rule that breaks earlier ends the watch at once.">
                <NumberInput id="rule-watch" min={1} max={GATE_LIMITS.watchMinutes} suffix="minutes" value={d.watchMinutes} onChange={(n) => set({ watchMinutes: n ?? DEFAULT_WATCH_MINUTES })} />
              </Field>
              {d.blocking && <WorkflowField value={d.workflowId} onChange={(workflowId) => set({ workflowId })} />}
            </FormGrid>
          )}
        </section>

        <section className="flex flex-col gap-4">
          <Field label="Name" required htmlFor="rule-name">
            <Input id="rule-name" value={d.name} maxLength={GATE_LIMITS.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Toggle checked={d.enabled} onChange={(enabled) => set({ enabled })} label="Enabled" />
        </section>
      </div>
    </Drawer>
  );
}

function ConfigFields({ d, onChange }: { d: RuleDraft; onChange: (config: RuleDraft['config']) => void }) {
  switch (d.kind) {
    case 'tests': {
      const c = d.config as GateConfig['tests'];
      const set = (next: Partial<GateConfig['tests']>) => onChange({ ...c, ...next });
      return (
        <>
          <FormGrid>
            <Field label="Tests that may fail" htmlFor="tests-max">
              <NumberInput id="tests-max" min={0} max={10_000} value={c.maxFailures} onChange={(n) => set({ maxFailures: n ?? 0 })} />
            </Field>
            <Field label="Tests that may become flaky" htmlFor="tests-flaky" hint="Empty: not checked.">
              <NumberInput id="tests-flaky" min={0} max={10_000} value={c.maxNewFlaky} onChange={(maxNewFlaky) => set({ maxNewFlaky })} />
            </Field>
          </FormGrid>
          <Toggle checked={c.onlyNew} onChange={(onlyNew) => set({ onlyNew })} label="Ignore failures that the base commit has too" description="A broken main branch then doesn’t block every pull request." />
          <Toggle checked={c.ignoreKnownFlaky} onChange={(ignoreKnownFlaky) => set({ ignoreKnownFlaky })} label="Ignore tests known to be flaky" description="Tests that passed and failed on the same commit before, or are in quarantine." />
        </>
      );
    }
    case 'coverage': {
      const c = d.config as GateConfig['coverage'];
      const set = (next: Partial<GateConfig['coverage']>) => onChange({ ...c, ...next });
      return (
        <FormGrid>
          <Field label="Changed lines covered" htmlFor="cov-patch" hint="Of the lines this commit adds or changes.">
            <NumberInput id="cov-patch" min={0} max={100} suffix="% or more" value={c.minPatch} onChange={(minPatch) => set({ minPatch })} />
          </Field>
          <Field label="Total coverage" htmlFor="cov-total" hint="Empty: not checked.">
            <NumberInput id="cov-total" min={0} max={100} suffix="% or more" value={c.minTotal} onChange={(minTotal) => set({ minTotal })} />
          </Field>
          <Field label="Largest drop" htmlFor="cov-drop" hint="Against the base commit, in percentage points.">
            <NumberInput id="cov-drop" min={0} max={100} suffix="points" value={c.maxDrop} onChange={(maxDrop) => set({ maxDrop })} />
          </Field>
          <Field label="Only coverage sent as" htmlFor="cov-flag" hint="The flag given to opsvornctl coverage. Empty: everything together.">
            <Input id="cov-flag" value={c.flag} maxLength={100} placeholder="unit" onChange={(e) => set({ flag: e.target.value })} />
          </Field>
        </FormGrid>
      );
    }
    case 'code_security': {
      const c = d.config as GateConfig['code_security'];
      return (
        <Field label="Severities that must not appear">
          <MultiSelect value={c.severities} onChange={(v) => onChange({ severities: GATE_SEVERITIES.filter((s) => v.includes(s)) })} options={GATE_SEVERITIES.map((s) => ({ value: s, label: titleCase(s) }))} placeholder="Choose severities" />
        </Field>
      );
    }
    case 'synthetics':
      return <p className="text-xs text-zinc-500">Start the tests from the same CI job. The check waits for them and fails when one of them does.</p>;
    case 'version': {
      const c = d.config as GateConfig['version'];
      return (
        <>
          <Toggle checked={c.errors} onChange={(errors) => onChange({ ...c, errors })} label="Error rate" description="Requests of the new version don’t fail clearly more often than those of the version before." />
          <Toggle checked={c.latency} onChange={(latency) => onChange({ ...c, latency })} label="Response time" description="The new version isn’t clearly slower." />
        </>
      );
    }
    case 'monitors':
      return <MonitorFields c={d.config as GateConfig['monitors']} onChange={onChange} />;
    case 'slo':
      return <SloFields c={d.config as GateConfig['slo']} onChange={onChange} />;
  }
}

function MonitorFields({ c, onChange }: { c: GateConfig['monitors']; onChange: (c: GateConfig['monitors']) => void }) {
  const monitors = useMonitors();
  const tags = useMemo(() => [...new Set(monitors.data?.flatMap((m) => m.tags) ?? [])].sort(), [monitors.data]);
  return (
    <>
      <Field label="Monitors" hint="Choose nothing here and below to use the monitors tagged with the service, such as service:checkout-api.">
        <MultiSelect
          value={c.monitorIds}
          onChange={(monitorIds) => onChange({ ...c, monitorIds })}
          options={(monitors.data ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.serviceName ?? undefined }))}
          placeholder="Monitors of the service"
          emptyText="No monitor matches"
        />
      </Field>
      <Field label="Monitors with a tag">
        <TagInput value={c.tags} onChange={(v) => onChange({ ...c, tags: v })} suggestions={tags} max={20} placeholder="team:checkout" />
      </Field>
      <Toggle checked={c.includeDegraded} onChange={(includeDegraded) => onChange({ ...c, includeDegraded })} label="Count warnings too" description="Monitors that are degraded or past their warning threshold." />
    </>
  );
}

function SloFields({ c, onChange }: { c: GateConfig['slo']; onChange: (c: GateConfig['slo']) => void }) {
  const slos = useSloList();
  return (
    <FormGrid>
      <Field label="SLOs" hint="Choose nothing to use the SLOs of the service.">
        <MultiSelect value={c.sloIds} onChange={(sloIds) => onChange({ ...c, sloIds })} options={(slos.data ?? []).map((s) => ({ value: s.id, label: s.name }))} placeholder="SLOs of the service" emptyText="No SLO matches" />
      </Field>
      <Field label="Error budget that must be left" htmlFor="slo-budget">
        <NumberInput id="slo-budget" min={0} max={100} suffix="% or more" value={c.minBudget} onChange={(n) => onChange({ ...c, minBudget: n ?? 0 })} />
      </Field>
    </FormGrid>
  );
}

function ScopeFields({ d, onChange }: { d: RuleDraft; onChange: (scope: GateScope) => void }) {
  const [range] = useState(() => ({ from: Date.now() - 86_400_000, to: Date.now() }));
  const services = useApmServices(range);
  const envs = useApmEnvs();
  const repos = useCoverageRepos();
  const set = (next: Partial<GateScope>) => onChange({ ...d.scope, ...next });
  const names = useMemo(() => [...new Set(services.data?.services.map((s) => s.service) ?? [])].sort(), [services.data]);
  const max = GATE_LIMITS.scope;
  return (
    <section className="flex flex-col gap-4">
      <div>
        <Eyebrow>Applies to</Eyebrow>
        <p className="mt-1 text-xs text-zinc-500">Empty fields match everything. An asterisk stands for any text, as in acme/* or release/*.</p>
      </div>
      <FormGrid>
        <Field label="Repositories">
          <TagInput value={d.scope.repos} onChange={(v) => set({ repos: v })} suggestions={repos.data?.map((r) => r.repo)} max={max} placeholder="acme/shop" />
        </Field>
        <Field label="Branches" hint={d.stage === 'build' ? 'The branch with the commit, not the one it goes into.' : undefined}>
          <TagInput value={d.scope.branches} onChange={(v) => set({ branches: v })} suggestions={['main']} max={max} placeholder="main" />
        </Field>
        <Field label="Services">
          <TagInput value={d.scope.services} onChange={(v) => set({ services: v })} suggestions={names} max={max} placeholder="checkout-api" />
        </Field>
        <Field label="Environments">
          <TagInput value={d.scope.envs} onChange={(v) => set({ envs: v })} suggestions={envs.data?.map((e) => e.env)} max={max} placeholder="prod" />
        </Field>
      </FormGrid>
    </section>
  );
}

function WorkflowField({ value, onChange }: { value: string | null; onChange: (id: string | null) => void }) {
  const workflows = useWorkflows();
  return (
    <Field label="Start a workflow" hint="A rollback, for example. Its steps can use {{ trigger.gate.service }} and {{ trigger.gate.version }}.">
      <MultiSelect
        single
        value={value ? [value] : []}
        onChange={(v) => onChange(v.at(-1) ?? null)}
        options={(workflows.data ?? []).map((w) => ({ value: w.id, label: w.name, hint: w.enabled ? undefined : 'Turned off' }))}
        placeholder="None"
        emptyText="No workflow matches"
      />
    </Field>
  );
}
