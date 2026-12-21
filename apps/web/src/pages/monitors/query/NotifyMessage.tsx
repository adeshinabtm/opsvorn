// The last step of a telemetry monitor: its name, the notification text (a template with
// variables and state sections, rendered live for each state) and who is notified.
import { Braces, WandSparkles } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import {
  defaultTelemetryMessage,
  renderMonitorMessage,
  TEMPLATE_SECTIONS,
  TEMPLATE_VARIABLES,
  templateWarnings,
  type TelemetryMonitorType,
  type TemplateState,
} from '@shared/monitorquery';
import { templateContext, type TemplateInput } from '@shared/monitorquery-eval';
import { Field, Input, SegmentedControl, Textarea } from '../../../components/form';
import { Button } from '../../../components/ui';
import type { TelemetryPreview } from './api';
import type { Cfg, DraftIssue } from './model';
import { IssueList, Step } from './parts';
import { PreviewWarnings } from './PreviewPanel';

/** What every telemetry editor gets from the monitor form. */
export interface TelemetryStepProps {
  type: TelemetryMonitorType;
  draft: Cfg;
  onDraft: (draft: Cfg) => void;
  selfId: string | null;
  /** Problems to show, tagged with their step. */
  issues: DraftIssue[];
  tele: TelemetryPreview;
  intervalSeconds: number;
  onInterval: (seconds: number) => void;
  name: string;
  onName: (name: string) => void;
  nameError: string | null;
  suggestedName: string;
  monitorUrl: string;
  /** Who is notified (severity, service, channels…), rendered in the last step. */
  paging: ReactNode;
}

const STATE_LABELS: Record<TemplateState, string> = { alert: 'Alert', warning: 'Warning', recovery: 'Recovery', no_data: 'No data' };
const SECTION_STATE: Record<(typeof TEMPLATE_SECTIONS)[number], TemplateState> = { is_alert: 'alert', is_warning: 'warning', is_recovery: 'recovery', is_no_data: 'no_data' };

/** Template variables that mean something for the monitor type. */
function variablesFor(type: TelemetryMonitorType, groupBy: string[]): { token: string; description: string }[] {
  const skip = new Set<string>(type === 'composite' ? ['value', 'threshold', 'warn_threshold', 'comparator', 'group', 'group.<tag>', 'window'] : []);
  if (type === 'error_tracking') ['warn_threshold', 'comparator'].forEach((v) => skip.add(v));
  if (!groupBy.length) ['group', 'group.<tag>'].forEach((v) => skip.add(v));
  return TEMPLATE_VARIABLES.filter((v) => !skip.has(v.name)).flatMap((v) =>
    v.name === 'group.<tag>' ? groupBy.slice(0, 3).map((k) => ({ token: `group.${k}`, description: `The group's ${k}` })) : [{ token: v.name, description: v.description }],
  );
}

export function NotifyMessage({
  type,
  name,
  onName,
  nameError,
  suggestedName,
  message,
  onMessage,
  groupBy,
  sample,
  children,
}: {
  type: TelemetryMonitorType;
  name: string;
  onName: (name: string) => void;
  nameError?: string | null;
  suggestedName: string;
  message: string;
  onMessage: (message: string) => void;
  /** Tag keys of the monitor's groups (error tracking: issue, service, env). */
  groupBy: string[];
  /** Example values for rendering the message in a state, from the preview when there is one. */
  sample: (state: TemplateState) => TemplateInput;
  /** Who is notified: severity, service, channels… */
  children?: ReactNode;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const states: TemplateState[] = type === 'error_tracking' || type === 'composite' ? ['alert', 'recovery'] : ['alert', 'warning', 'recovery', 'no_data'];
  const sections = TEMPLATE_SECTIONS.filter((s) => states.includes(SECTION_STATE[s]));
  const [picked, setPicked] = useState<TemplateState>('alert');
  const state = states.includes(picked) ? picked : 'alert';
  const fallback = defaultTelemetryMessage(type, groupBy.length > 0);
  const context = templateContext(sample(state));
  // Values the example can't know yet show where they go: the alert threshold is required and a warning always has its threshold.
  if (!context.values.value) context.values.value = '<value>';
  if (!context.values.threshold) context.values.threshold = '<threshold>';
  if (state === 'warning' && !context.values.warn_threshold) context.values.warn_threshold = '<warn_threshold>';
  const rendered = renderMonitorMessage(message.trim() ? message : fallback, context);
  const warnings = templateWarnings(message);

  // Inserts at the cursor (wrapping the selection for sections) and keeps the caret after it.
  const insert = (before: string, after = '') => {
    const el = ref.current;
    const start = el?.selectionStart ?? message.length;
    const end = el?.selectionEnd ?? message.length;
    const selected = message.slice(start, end);
    onMessage(message.slice(0, start) + before + selected + after + message.slice(end));
    const caret = start + before.length + selected.length;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(caret, caret);
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <Field
        label="Monitor name"
        htmlFor="monitor-name"
        error={nameError}
        hint="Shown in lists, alert titles and notifications. Leave it empty to use the suggestion from the definition."
        aside={
          suggestedName && suggestedName !== name.trim() ? (
            <Button size="xs" variant="ghost" icon={<WandSparkles />} onClick={() => onName(suggestedName)} title={suggestedName}>
              Use suggested name
            </Button>
          ) : null
        }
      >
        <Input
          id="monitor-name"
          name="name"
          value={name}
          onChange={(e) => onName(e.target.value)}
          placeholder={suggestedName}
          maxLength={200}
          aria-invalid={nameError ? true : undefined}
        />
      </Field>

      <div className="grid grid-cols-1 gap-4 2xl:grid-cols-2">
        <Field
          label="Message"
          htmlFor="monitor-message"
          hint="Sent with the alert and to its channels. Leave it empty to use the default shown as the placeholder."
          aside={
            !message.trim() ? (
              <Button size="xs" variant="ghost" icon={<Braces />} onClick={() => onMessage(fallback)}>
                Edit the default
              </Button>
            ) : null
          }
        >
          <Textarea
            id="monitor-message"
            ref={ref}
            mono
            rows={7}
            value={message}
            onChange={(e) => onMessage(e.target.value)}
            placeholder={fallback}
            maxLength={4000}
            spellCheck={false}
          />
          <div className="flex flex-wrap items-center gap-1" aria-label="Insert a variable">
            {variablesFor(type, groupBy).map((v) => (
              <button
                key={v.token}
                type="button"
                title={v.description}
                onClick={() => insert(`{{${v.token}}}`)}
                className="h-5 cursor-pointer rounded border border-zinc-800 bg-zinc-900/60 px-1.5 font-mono text-[10.5px] text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-100"
              >
                {v.token}
              </button>
            ))}
            <span className="mx-1 h-3 w-px bg-zinc-800" />
            {sections.map((s) => (
              <button
                key={s}
                type="button"
                title={`Text only sent for ${STATE_LABELS[SECTION_STATE[s]].toLowerCase()} notifications`}
                onClick={() => insert(`{{#${s}}}`, `{{/${s}}}`)}
                className="h-5 cursor-pointer rounded border border-accent-500/25 bg-accent-500/[0.06] px-1.5 font-mono text-[10.5px] text-accent-200/90 transition-colors hover:border-accent-500/50 hover:text-accent-100"
              >
                #{s}
              </button>
            ))}
          </div>
          <PreviewWarnings warnings={warnings} />
        </Field>

        <div className="flex min-w-0 flex-col gap-1.5" data-testid="message-preview">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-zinc-300">Rendered</span>
            <SegmentedControl<TemplateState> size="sm" value={state} onChange={setPicked} options={states.map((s) => ({ value: s, label: STATE_LABELS[s] }))} />
          </div>
          <div className="min-h-[9.5rem] rounded-md border border-zinc-800 bg-zinc-950/40 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-zinc-200">
            {rendered || <span className="font-sans text-zinc-500 italic">Nothing is rendered for this state; the alert keeps its title and details.</span>}
          </div>
          <p className="text-xs text-zinc-500">With example values{type === 'composite' ? '' : ' from the preview'}. The alert title names the monitor and what triggered it.</p>
        </div>
      </div>

      {children}
    </div>
  );
}

/** The last step of every telemetry editor. */
export function NotifyStep({ n, groupBy, sample, ...p }: TelemetryStepProps & { n: number; groupBy: string[]; sample: (state: TemplateState) => TemplateInput }) {
  const message = typeof p.draft.message === 'string' ? p.draft.message : '';
  return (
    <Step n={n} id={`step-${n}`} title="Notify your team" description="Name the monitor, write what responders read, and choose who is paged.">
      <NotifyMessage
        type={p.type}
        name={p.name}
        onName={p.onName}
        nameError={p.nameError}
        suggestedName={p.suggestedName}
        message={message}
        onMessage={(m) => p.onDraft({ ...p.draft, message: m })}
        groupBy={groupBy}
        sample={sample}
      >
        <IssueList issues={p.issues.filter((i) => i.step === 'notify')} />
        {p.paging}
      </NotifyMessage>
    </Step>
  );
}
