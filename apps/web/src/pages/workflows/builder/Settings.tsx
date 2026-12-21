// The inspector shown when nothing on the canvas is selected: the workflow's name and labels,
// whether it is on, and the run settings stored in its definition.
import { BookOpen, Settings2 } from 'lucide-react';
import { useMemo } from 'react';
import { WORKFLOW_LIMITS, type ValidationIssue, type WorkflowDetail, type WorkflowSettings } from '@shared/workflows';
import { DescriptionList, RelativeTime } from '../../../components/data';
import { Field, Input, MultiSelect, NumberInput, TagInput, Textarea, Toggle } from '../../../components/form';
import type { WorkflowMeta } from '../api';
import { useBuilder } from './context';
import { IssueList, Section } from './StepEditor';

export type Meta = WorkflowMeta & { enabled: boolean };

interface Props {
  meta: Meta;
  settings: WorkflowSettings | undefined;
  onMeta: (patch: Partial<Meta>, tag?: string) => void;
  onSettings: (fn: (s: WorkflowSettings) => WorkflowSettings, tag?: string) => void;
  issues: ValidationIssue[];
  /** Errors anywhere in the workflow; a workflow with errors can be saved only while off. */
  errorCount: number;
  readOnly: boolean;
  workflow?: WorkflowDetail;
  tagSuggestions: string[];
  teamSuggestions: string[];
}

export function SettingsPanel({ meta, settings, onMeta, onSettings, issues, errorCount, readOnly, workflow, tagSuggestions, teamSuggestions }: Props) {
  const { options } = useBuilder();
  const channels = useMemo(() => (options?.channels ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type })), [options]);
  const teamListId = 'wf-team-suggestions';

  return (
    <div className="flex flex-col gap-5">
      <header className="flex items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-zinc-800 text-zinc-300 ring-1 ring-zinc-700 ring-inset">
          <Settings2 className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">Workflow</div>
          <h2 className="text-sm font-semibold text-zinc-100">Settings</h2>
          <p className="mt-0.5 text-xs text-zinc-500">Select the trigger or a step on the canvas to edit it.</p>
        </div>
      </header>

      <IssueList issues={issues} />

      <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-5">
        <Section title="About">
          <Field label="Name" required>
            <Input value={meta.name} maxLength={120} onChange={(e) => onMeta({ name: e.target.value }, 'meta-name')} placeholder="Restart pods on OOM alerts" />
          </Field>
          <Field label="Description" hint="What it does and when. Markdown is fine; runbooks show it to responders.">
            <Textarea rows={4} value={meta.description ?? ''} maxLength={4000} onChange={(e) => onMeta({ description: e.target.value }, 'meta-description')} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Team">
              <Input value={meta.team ?? ''} maxLength={80} list={teamListId} onChange={(e) => onMeta({ team: e.target.value }, 'meta-team')} placeholder="platform" />
              <datalist id={teamListId}>
                {teamSuggestions.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </Field>
            <Field label="Tags">
              <TagInput value={meta.tags ?? []} onChange={(tags) => onMeta({ tags })} suggestions={tagSuggestions} max={20} />
            </Field>
          </div>
        </Section>

        <Section title="Availability">
          <Toggle
            checked={meta.enabled}
            onChange={(enabled) => onMeta({ enabled })}
            label="Turned on"
            description={
              meta.enabled && errorCount > 0
                ? `Fix ${errorCount === 1 ? 'the error' : `the ${errorCount} errors`} first; a workflow with errors is saved turned off.`
                : 'Its trigger starts runs. While off, it can still be run by hand.'
            }
          />
          <Toggle
            checked={!!meta.runbook}
            onChange={(runbook) => onMeta({ runbook })}
            label={
              <span className="inline-flex items-center gap-1.5">
                <BookOpen className="size-3.5 text-zinc-400" />
                Runbook
              </span>
            }
            description="List it under Runbooks so responders can run it from alerts and incidents with a form for its inputs."
          />
        </Section>

        <Section title="Runs">
          <Field label="Concurrent runs" hint="More runs wait in the queue until one finishes." error={issues.find((i) => i.message.startsWith('Concurrent'))?.message}>
            <NumberInput
              value={settings?.maxConcurrentRuns ?? null}
              placeholder="5"
              min={1}
              max={50}
              onChange={(n) => onSettings((s) => ({ ...s, maxConcurrentRuns: n ?? undefined }), 'max-runs')}
            />
          </Field>
          <Field label="When a run fails, notify" hint="Sends the run’s error and a link to it.">
            <MultiSelect
              options={channels}
              value={settings?.notifyOnFailure ?? []}
              onChange={(v) => onSettings((s) => ({ ...s, notifyOnFailure: v.length ? v : undefined }))}
              placeholder="Nobody"
              emptyText="No notification channels yet"
            />
          </Field>
          <p className="text-[11px] leading-relaxed text-zinc-500">
            Limits: {WORKFLOW_LIMITS.maxSteps} steps, {WORKFLOW_LIMITS.maxDepth} levels of nesting, {WORKFLOW_LIMITS.maxForEachItems.toLocaleString()} items per loop.
          </p>
        </Section>
      </fieldset>

      {workflow && (
        <Section title="History">
          <DescriptionList
            items={[
              ['Saved version', `v${workflow.version}`],
              ['Last saved', <RelativeTime value={workflow.updatedAt} />],
              workflow.updatedBy && ['Saved by', workflow.updatedBy],
              ['Created', <RelativeTime value={workflow.createdAt} />],
            ]}
          />
        </Section>
      )}
    </div>
  );
}
