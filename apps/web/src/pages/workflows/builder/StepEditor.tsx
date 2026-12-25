// The inspector for one step: its name and id, the settings of its kind, and error handling.
import clsx from 'clsx';
import { CircleAlert, Copy, Info, Plug, Plus, ShieldAlert, ShieldCheck, Trash2, TriangleAlert, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  ACTION_MAP,
  CONNECTION_INFO,
  CONTROL_STEPS,
  stepTitle,
  WORKFLOW_LIMITS,
  type ActionStep,
  type ApprovalStep,
  type ForEachStep,
  type IfStep,
  type OnError,
  type ParallelStep,
  type ScriptStep,
  type StopStep,
  type SwitchStep,
  type ValidationIssue,
  type WaitStep,
  type WorkflowStep,
} from '@shared/workflows';
import { Field, Input, MultiSelect, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../../components/form';
import { categoryLabel, pluralize } from '../../../lib/format';
import { Button } from '../../../components/ui';
import { confirmDialog } from '../../../lib/confirm';
import { StepGlyph } from '../common';
import type { StepCommand } from './Canvas';
import { useBuilder } from './context';
import { ActionFieldInput, DurationInput, TemplateInput } from './fields';
import { countRefs, STEP_ID_RE } from './tree';

export type StepChange = (fn: (s: WorkflowStep) => WorkflowStep, tag?: string) => void;

interface Props {
  step: WorkflowStep;
  issues: ValidationIssue[];
  readOnly: boolean;
  /** A risky action with no approval before it. */
  needsApproval: boolean;
  onChange: StepChange;
  /** Renames the step (and every reference to it); returns an error message when it can't. */
  onRename: (to: string) => string | null;
  onCommand: (cmd: StepCommand) => void;
  onAddApproval: () => void;
}

export function StepEditor({ step, issues, readOnly, needsApproval, onChange, onRename, onCommand, onAddApproval }: Props) {
  const { isAdmin } = useBuilder();
  const action = step.kind === 'action' ? ACTION_MAP[step.action] : undefined;
  const control = CONTROL_STEPS.find((c) => c.kind === step.kind);
  const locked = readOnly || (step.kind === 'script' && !isAdmin);
  const patch = <T extends WorkflowStep>(p: Partial<T>, tag?: string) => onChange((s) => ({ ...s, ...p }) as WorkflowStep, tag);

  return (
    <div className="flex flex-col gap-5">
      <header className="flex items-start gap-3">
        <StepGlyph step={step} />
        <div className="min-w-0 flex-1">
          <div className="text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{action ? `${categoryLabel(action.group)} action` : 'Flow control'}</div>
          <h2 className="truncate text-sm font-semibold text-zinc-100">{stepTitle(step)}</h2>
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{action?.description ?? control?.description ?? ''}</p>
        </div>
      </header>

      <IssueList issues={issues} />

      {needsApproval && (
        <div className="flex gap-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] p-3">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-300" />
          <div className="min-w-0 flex-1 text-xs leading-relaxed text-amber-100/90">
            <p className="font-medium text-amber-200">This action changes production systems</p>
            <p className="mt-0.5 text-amber-100/70">Nothing asks a person first. Add an approval step so a responder confirms before it runs.</p>
            {!readOnly && (
              <Button size="xs" variant="secondary" className="mt-2" onClick={onAddApproval}>
                <ShieldCheck className="size-3.5" />
                Add approval before
              </Button>
            )}
          </div>
        </div>
      )}

      <fieldset disabled={locked} className="flex min-w-0 flex-col gap-5">
        <Section title="Step">
          <Field label="Name" hint="Shown on the canvas and in the run timeline.">
            <Input value={step.name ?? ''} placeholder={stepTitle({ ...step, name: undefined })} onChange={(e) => patch({ name: e.target.value || undefined }, 'name')} />
          </Field>
          <StepIdField key={step.id} id={step.id} onRename={onRename} />
          <Toggle
            size="sm"
            checked={!!step.disabled}
            onChange={(v) => patch({ disabled: v || undefined })}
            label="Skip this step"
            description="Runs pass over it (and its branches) as if it were not there."
          />
        </Section>

        {step.kind === 'action' && <ActionSection step={step} onChange={onChange} />}
        {step.kind === 'if' && <IfSection step={step} patch={patch} />}
        {step.kind === 'switch' && <SwitchSection step={step} patch={patch} />}
        {step.kind === 'foreach' && <ForEachSection step={step} patch={patch} />}
        {step.kind === 'parallel' && <ParallelSection step={step} patch={patch} />}
        {step.kind === 'wait' && <WaitSection step={step} patch={patch} />}
        {step.kind === 'approval' && <ApprovalSection step={step} patch={patch} />}
        {step.kind === 'script' && <ScriptSection step={step} patch={patch} locked={locked} />}
        {step.kind === 'stop' && <StopSection step={step} patch={patch} />}

        {step.kind !== 'stop' && <ErrorHandling step={step} patch={patch} onChange={onChange} />}
      </fieldset>

      {step.kind === 'script' && !isAdmin && (
        <p className="flex items-start gap-2 rounded-md bg-zinc-800/50 px-3 py-2 text-xs text-zinc-400">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          Only admins can change script steps, because scripts run code on the server.
        </p>
      )}

      {!readOnly && (
        <div className="flex items-center gap-2 border-t border-zinc-800 pt-4">
          <Button size="sm" variant="secondary" onClick={() => onCommand('duplicate')}>
            <Copy className="size-3.5" />
            Duplicate
          </Button>
          <Button size="sm" variant="ghost" className="text-rose-300 hover:text-rose-200" onClick={() => onCommand('delete')} disabled={locked}>
            <Trash2 className="size-3.5" />
            Delete step
          </Button>
        </div>
      )}
    </div>
  );
}

export function IssueList({ issues }: { issues: ValidationIssue[] }) {
  if (!issues.length) return null;
  return (
    <ul className="flex flex-col gap-1.5">
      {issues.map((i, n) => (
        <li
          key={n}
          className={clsx(
            'flex items-start gap-2 rounded-md px-2.5 py-1.5 text-xs leading-relaxed',
            i.level === 'error' ? 'bg-rose-500/10 text-rose-200' : 'bg-amber-500/10 text-amber-200',
          )}
        >
          {i.level === 'error' ? <CircleAlert className="mt-0.5 size-3.5 shrink-0" /> : <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />}
          {i.message}
        </li>
      ))}
    </ul>
  );
}

export function Section({ title, children, aside }: { title: ReactNode; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-3.5">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800/80 pb-1.5">
        <h3 className="text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

function StepIdField({ id, onRename }: { id: string; onRename: (to: string) => string | null }) {
  const { def } = useBuilder();
  const [draft, setDraft] = useState(id);
  const [error, setError] = useState<string | null>(null);
  const refs = countRefs(def, id);
  const commit = () => {
    const to = draft.trim();
    if (to === id) return setError(null);
    if (!STEP_ID_RE.test(to)) return setError('Start with a lowercase letter; use a-z, 0-9 and _ (40 at most).');
    const e = onRename(to);
    setError(e);
  };
  return (
    <Field
      label="Step id"
      error={error}
      hint={
        <>
          Later steps read its result as <code className="font-mono text-zinc-400">steps.{id}.output</code>.
          {refs > 0 && ` Used in ${refs} place${refs === 1 ? '' : 's'}; renaming updates them.`}
        </>
      }
    >
      <Input
        mono
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'));
          setError(null);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') {
            setDraft(id);
            setError(null);
          }
        }}
      />
    </Field>
  );
}

type Patch<T extends WorkflowStep> = (p: Partial<T>, tag?: string) => void;

// ------------------------------------------------------------------ actions

function ActionSection({ step, onChange }: { step: ActionStep; onChange: StepChange }) {
  const { options } = useBuilder();
  const a = ACTION_MAP[step.action];
  const [more, setMore] = useState(() => !!a?.fields.some((f) => f.advanced && step.inputs?.[f.key] !== undefined && step.inputs[f.key] !== f.default));
  if (!a) return <p className="text-xs text-rose-300">Unknown action “{step.action}”. Delete this step or edit the JSON.</p>;
  const setInput = (key: string, v: unknown) =>
    onChange((s) => {
      const inputs = { ...((s as ActionStep).inputs ?? {}) };
      if (v === undefined) delete inputs[key];
      else inputs[key] = v;
      return { ...s, inputs } as ActionStep;
    }, `in:${key}`);
  const conns = (options?.connections ?? []).filter((c) => c.kind === a.connection);
  const info = a.connection ? CONNECTION_INFO[a.connection] : null;
  const basic = a.fields.filter((f) => !f.advanced);
  const advanced = a.fields.filter((f) => f.advanced);
  const field = (f: (typeof a.fields)[number]) => (
    <Field key={f.key} label={f.label} required={f.required} hint={f.help}>
      <ActionFieldInput field={f} value={step.inputs?.[f.key]} onChange={(v) => setInput(f.key, v)} stepId={step.id} />
    </Field>
  );
  return (
    <>
      {info && (
        <Section
          title="Connection"
          aside={
            <Link to="/workflows/connections" className="text-[11px] text-zinc-500 hover:text-accent-300">
              Manage connections
            </Link>
          }
        >
          <Field
            label={`${info.label} connection`}
            required={!a.connectionOptional}
            hint={a.connectionOptional ? 'Optional: adds base URL, auth headers and secrets to the request.' : `Credentials are stored encrypted and never shown to the run.`}
          >
            {conns.length || step.connectionId ? (
              <Select
                value={step.connectionId ?? ''}
                onChange={(e) => onChange((s) => ({ ...s, connectionId: e.target.value || null }) as ActionStep)}
                placeholder={a.connectionOptional ? 'No connection' : 'Choose a connection…'}
                options={[
                  ...conns.map((c) => ({ value: c.id, label: c.name })),
                  ...(step.connectionId && !conns.some((c) => c.id === step.connectionId) ? [{ value: step.connectionId, label: 'Missing connection' }] : []),
                ]}
              />
            ) : (
              <div className="flex items-center gap-2 rounded-md border border-dashed border-zinc-700 px-3 py-2 text-xs text-zinc-400">
                <Plug className="size-3.5 shrink-0" />
                <span className="flex-1">No {info.label} connections yet.</span>
                <Link to="/workflows/connections" className="font-medium text-accent-300 hover:text-accent-200">
                  Add one
                </Link>
              </div>
            )}
          </Field>
        </Section>
      )}
      <Section title="Inputs">
        {basic.length ? basic.map(field) : <p className="text-xs text-zinc-500">This action has no inputs.</p>}
        {advanced.length > 0 && (
          <div className="flex flex-col gap-3.5">
            <button type="button" onClick={() => setMore((v) => !v)} className="self-start text-xs font-medium text-zinc-400 hover:text-zinc-200">
              {more ? 'Fewer options' : `More options (${advanced.length})`}
            </button>
            {more && advanced.map(field)}
          </div>
        )}
      </Section>
      {a.output.length > 0 && (
        <div className="rounded-md bg-zinc-900/80 px-3 py-2.5 text-xs text-zinc-500 ring-1 ring-zinc-800">
          <span className="text-zinc-400">Output</span> · later steps can read{' '}
          {a.output.map((k, i) => (
            <span key={k}>
              {i > 0 && ', '}
              <code className="font-mono text-[11px] text-zinc-300">
                steps.{step.id}.output.{k}
              </code>
            </span>
          ))}
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ flow control

function IfSection({ step, patch }: { step: IfStep; patch: Patch<IfStep> }) {
  return (
    <Section title="Condition">
      <Field label="Run “Then” when" required hint="An expression, for example trigger.alert.severity == 'critical' and trigger.service.name == 'checkout'. Otherwise “Else” runs.">
        <TemplateInput mode="expression" value={step.condition} onChange={(v) => patch({ condition: v }, 'cond')} stepId={step.id} multiline rows={2} placeholder="trigger.alert.severity == 'critical'" />
      </Field>
    </Section>
  );
}

function SwitchSection({ step, patch }: { step: SwitchStep; patch: Patch<SwitchStep> }) {
  const setCase = (i: number, p: Partial<SwitchStep['cases'][number]>, tag: string) => patch({ cases: step.cases.map((c, j) => (j === i ? { ...c, ...p } : c)) }, `${tag}${i}`);
  const removeCase = async (i: number) => {
    const c = step.cases[i]!;
    if (c.steps.length && !(await confirmDialog({ title: 'Delete this case?', message: `Its ${c.steps.length} step${c.steps.length === 1 ? '' : 's'} will be deleted too.`, confirmLabel: 'Delete case', danger: true }))) return;
    patch({ cases: step.cases.filter((_, j) => j !== i) });
  };
  return (
    <Section title="Switch">
      <Field label="Value" required hint="Compared with each case in turn; the first equal case runs, otherwise Default.">
        <TemplateInput mode="expression" value={step.value} onChange={(v) => patch({ value: v }, 'value')} stepId={step.id} placeholder="{{trigger.alert.severity}}" />
      </Field>
      <Field label="Cases">
        <div className="flex flex-col gap-2">
          {step.cases.map((c, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input mono value={c.value} placeholder="Value" onChange={(e) => setCase(i, { value: e.target.value }, 'cv')} className="min-w-0 flex-1" aria-label={`Case ${i + 1} value`} />
              <Input value={c.label ?? ''} placeholder="Label (optional)" onChange={(e) => setCase(i, { label: e.target.value || undefined }, 'cl')} className="min-w-0 flex-1" aria-label={`Case ${i + 1} label`} />
              <button
                type="button"
                aria-label="Delete case"
                disabled={step.cases.length <= 1}
                onClick={() => void removeCase(i)}
                className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-zinc-500 hover:bg-zinc-800 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-30"
              >
                <X className="size-4" />
              </button>
            </div>
          ))}
          <Button size="xs" variant="ghost" className="self-start" onClick={() => patch({ cases: [...step.cases, { value: '', steps: [] }] })}>
            <Plus className="size-3.5" />
            Add case
          </Button>
        </div>
      </Field>
    </Section>
  );
}

function ForEachSection({ step, patch }: { step: ForEachStep; patch: Patch<ForEachStep> }) {
  return (
    <Section title="Loop">
      <Field label="Items" required hint="A list to loop over. Inside the loop, item is the current element and index its position.">
        <TemplateInput mode="expression" value={step.items} onChange={(v) => patch({ items: v }, 'items')} stepId={step.id} placeholder="steps.find_pods.output.pods" />
      </Field>
      <Field label="At the same time" hint={`How many items run at once (1 to ${WORKFLOW_LIMITS.maxConcurrency}). Results keep the list order.`}>
        <NumberInput value={step.concurrency ?? 1} min={1} max={WORKFLOW_LIMITS.maxConcurrency} onChange={(n) => patch({ concurrency: n ?? 1 }, 'conc')} suffix="items" />
      </Field>
    </Section>
  );
}

function ParallelSection({ step, patch }: { step: ParallelStep; patch: Patch<ParallelStep> }) {
  const remove = async (i: number) => {
    const b = step.branches[i]!;
    if (b.steps.length && !(await confirmDialog({ title: 'Delete this branch?', message: `Its ${b.steps.length} step${b.steps.length === 1 ? '' : 's'} will be deleted too.`, confirmLabel: 'Delete branch', danger: true }))) return;
    patch({ branches: step.branches.filter((_, j) => j !== i) });
  };
  return (
    <Section title="Branches">
      <p className="-mt-1 text-xs leading-relaxed text-zinc-500">Every branch starts at once and runs to its end. The step finishes when all of them have, and fails if any branch failed.</p>
      <div className="flex flex-col gap-2">
        {step.branches.map((b, i) => (
          <div key={i} className="flex items-center gap-2">
            <Input value={b.name} placeholder={`Branch ${i + 1}`} onChange={(e) => patch({ branches: step.branches.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) }, `bn${i}`)} className="min-w-0 flex-1" aria-label={`Branch ${i + 1} name`} />
            <span className="w-14 shrink-0 text-right text-[11px] text-zinc-500 tabular">
              {b.steps.length} step{b.steps.length === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              aria-label="Delete branch"
              disabled={step.branches.length <= 1}
              onClick={() => void remove(i)}
              className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-zinc-500 hover:bg-zinc-800 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-30"
            >
              <X className="size-4" />
            </button>
          </div>
        ))}
        <Button size="xs" variant="ghost" className="self-start" onClick={() => patch({ branches: [...step.branches, { name: `Branch ${step.branches.length + 1}`, steps: [] }] })}>
          <Plus className="size-3.5" />
          Add branch
        </Button>
      </div>
    </Section>
  );
}

function WaitSection({ step, patch }: { step: WaitStep; patch: Patch<WaitStep> }) {
  const mode = step.until !== undefined ? 'until' : 'for';
  const fromData = typeof step.seconds === 'string';
  return (
    <Section title="Wait">
      <SegmentedControl
        size="sm"
        value={mode}
        onChange={(m) => patch(m === 'until' ? { until: '', seconds: undefined } : { until: undefined, seconds: 300 })}
        options={[
          { value: 'for', label: 'For a while' },
          { value: 'until', label: 'Until a time' },
        ]}
      />
      {mode === 'for' ? (
        <Field
          label="Duration"
          required
          hint={`Up to 7 days. The run sleeps without holding a worker.`}
          aside={
            <button type="button" className="text-[11px] text-zinc-500 hover:text-accent-300" onClick={() => patch({ seconds: fromData ? 300 : '{{inputs.minutes * 60}}' })}>
              {fromData ? 'Use a fixed duration' : 'Use data instead'}
            </button>
          }
        >
          {fromData ? (
            <TemplateInput value={step.seconds as string} onChange={(v) => patch({ seconds: v }, 'secs')} stepId={step.id} placeholder="{{inputs.minutes * 60}}" />
          ) : (
            <DurationInput seconds={typeof step.seconds === 'number' ? step.seconds : undefined} onChange={(s) => patch({ seconds: s }, 'secs')} />
          )}
        </Field>
      ) : (
        <Field label="Until" required hint="A date and time (ISO 8601 or epoch milliseconds), usually from data. Times in the past continue at once.">
          <TemplateInput value={step.until ?? ''} onChange={(v) => patch({ until: v }, 'until')} stepId={step.id} placeholder="{{trigger.body.maintenanceEndsAt}}" />
        </Field>
      )}
    </Section>
  );
}

function ApprovalSection({ step, patch }: { step: ApprovalStep; patch: Patch<ApprovalStep> }) {
  const { options } = useBuilder();
  return (
    <Section title="Approval">
      <Field label="Title">
        <TemplateInput value={step.title ?? ''} onChange={(v) => patch({ title: v || undefined }, 'title')} stepId={step.id} mono={false} placeholder="Restart checkout in production?" />
      </Field>
      <Field label="Message" required hint="What the approver sees. Include the evidence they need to decide.">
        <TemplateInput value={step.message} onChange={(v) => patch({ message: v }, 'msg')} stepId={step.id} multiline rows={4} mono={false} placeholder="{{trigger.alert.summary}} has fired for 10 minutes. Restart the deployment?" />
      </Field>
      <Field label="Approvers" hint="Leave empty to let any responder decide. Admins can always decide.">
        <MultiSelect
          value={step.approverIds ?? []}
          onChange={(v) => patch({ approverIds: v })}
          options={(options?.users ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }))}
          placeholder="Any responder"
        />
      </Field>
      <Field label="Ask in channels" hint="Posts the request with links to approve or reject. It always appears under Approvals.">
        <MultiSelect
          value={step.channelIds ?? []}
          onChange={(v) => patch({ channelIds: v })}
          options={(options?.channels ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
          placeholder="Only in Opsvorn"
          emptyText="No notification channels yet"
        />
      </Field>
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="Expires after">
          <DurationInput seconds={step.timeoutSec ?? 3600} onChange={(s) => patch({ timeoutSec: s }, 'timeout')} />
        </Field>
        <Field label="When it expires">
          <Select
            value={step.onTimeout ?? 'reject'}
            onChange={(e) => patch({ onTimeout: e.target.value as 'reject' | 'approve' })}
            options={[
              { value: 'reject', label: 'Reject' },
              { value: 'approve', label: 'Approve' },
            ]}
          />
        </Field>
      </div>
      <p className="-mt-1 text-xs leading-relaxed text-zinc-500">
        A rejection fails this step. To do something else instead, set “If it fails” to run an error branch. Output: <code className="font-mono text-[11px] text-zinc-300">approved</code>,{' '}
        <code className="font-mono text-[11px] text-zinc-300">decidedBy</code>, <code className="font-mono text-[11px] text-zinc-300">comment</code>.
      </p>
    </Section>
  );
}

const SCRIPT_PLACEHOLDER = `// Variables: trigger, inputs, steps, run, workflow, item, index, error, now
const pods = steps.find_pods?.output?.items ?? [];
console.log('found', pods.length);
return { names: pods.map((p) => p.name) };`;

function ScriptSection({ step, patch, locked }: { step: ScriptStep; patch: Patch<ScriptStep>; locked: boolean }) {
  return (
    <Section title="Script">
      <Field label="JavaScript" required hint="A synchronous function body. Its return value (JSON) is the step output; console.log lines go to the step log. No network, files, timers or require.">
        <Textarea mono rows={12} value={step.code} readOnly={locked} spellCheck={false} placeholder={SCRIPT_PLACEHOLDER} onChange={(e) => patch({ code: e.target.value }, 'code')} className="text-[12px]" />
      </Field>
      <Field label="Time limit" hint={`Up to ${WORKFLOW_LIMITS.maxScriptSec} seconds.`}>
        <NumberInput value={step.timeoutSec ?? 1} min={0.01} max={WORKFLOW_LIMITS.maxScriptSec} step={0.1} suffix="sec" onChange={(n) => patch({ timeoutSec: n ?? undefined }, 'timeout')} />
      </Field>
    </Section>
  );
}

function StopSection({ step, patch }: { step: StopStep; patch: Patch<StopStep> }) {
  return (
    <Section title="Stop">
      <Field label="End the run as">
        <SegmentedControl
          size="sm"
          value={step.status}
          onChange={(v) => patch({ status: v })}
          options={[
            { value: 'succeeded', label: 'Succeeded' },
            { value: 'failed', label: 'Failed' },
            { value: 'cancelled', label: 'Cancelled' },
          ]}
        />
      </Field>
      <Field label="Message" hint="Shown on the run.">
        <TemplateInput value={step.message ?? ''} onChange={(v) => patch({ message: v || undefined }, 'msg')} stepId={step.id} mono={false} placeholder="Nothing to do: {{trigger.service.name}} recovered on its own" />
      </Field>
    </Section>
  );
}

// ------------------------------------------------------------------ errors, retries and timeouts

function ErrorHandling({ step, patch, onChange }: { step: WorkflowStep; patch: Patch<WorkflowStep>; onChange: StepChange }) {
  const canRetry = step.kind === 'action' || step.kind === 'script';
  const action = step.kind === 'action' ? ACTION_MAP[step.action] : undefined;
  const onError = step.onError ?? 'fail';
  const setOnError = async (v: OnError) => {
    if (v === 'branch') return onChange((s) => ({ ...s, onError: 'branch', errorSteps: s.errorSteps ?? [] }));
    const n = step.errorSteps?.length ?? 0;
    if (n && !(await confirmDialog({ title: 'Remove the error branch?', message: `Its ${n} step${n === 1 ? '' : 's'} will be deleted.`, confirmLabel: 'Remove branch', danger: true }))) return;
    onChange((s) => {
      const next = { ...s, onError: v === 'fail' ? undefined : v };
      delete next.errorSteps;
      return next as WorkflowStep;
    });
  };
  return (
    <Section title="If it fails">
      <SegmentedControl<OnError>
        size="sm"
        value={onError}
        onChange={(v) => void setOnError(v)}
        options={[
          { value: 'fail', label: 'Fail the run' },
          { value: 'continue', label: 'Continue' },
          { value: 'branch', label: 'Run error branch' },
        ]}
      />
      <p className="-mt-1.5 text-xs leading-relaxed text-zinc-500">
        {onError === 'fail' && 'The run stops and is marked failed (after any retries).'}
        {onError === 'continue' && 'The failure is recorded and the run carries on with the next step.'}
        {onError === 'branch' && 'The steps in the error lane run with error.message available, then the run carries on.'}
      </p>
      {canRetry && (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
          <Field label="Retries">
            <NumberInput
              value={step.retry?.attempts ?? 0}
              min={0}
              max={WORKFLOW_LIMITS.maxRetries}
              onChange={(n) => patch({ retry: n ? { attempts: n, backoffSec: step.retry?.backoffSec ?? 10, factor: step.retry?.factor ?? 2 } : undefined }, 'retry')}
            />
          </Field>
          <Field label="First delay">
            <NumberInput
              value={step.retry?.backoffSec ?? 10}
              min={0}
              max={WORKFLOW_LIMITS.maxBackoffSec}
              suffix="sec"
              disabled={!step.retry?.attempts}
              onChange={(n) => step.retry && patch({ retry: { ...step.retry, backoffSec: n ?? 0 } }, 'backoff')}
            />
          </Field>
          <Field label="Multiplier">
            <NumberInput
              value={step.retry?.factor ?? 2}
              min={1}
              max={10}
              step={0.5}
              suffix="×"
              disabled={!step.retry?.attempts}
              onChange={(n) => step.retry && patch({ retry: { ...step.retry, factor: n ?? 1 } }, 'factor')}
            />
          </Field>
        </div>
      )}
      {action && (
        <Field label="Timeout" hint={`Default ${pluralize(action.timeoutSec, 'second')}; at most ${WORKFLOW_LIMITS.maxTimeoutSec}. Each attempt gets the full timeout.`}>
          <NumberInput value={step.timeoutSec} min={0.1} max={WORKFLOW_LIMITS.maxTimeoutSec} placeholder={String(action.timeoutSec)} suffix="sec" onChange={(n) => patch({ timeoutSec: n ?? undefined }, 'timeout')} />
        </Field>
      )}
    </Section>
  );
}
