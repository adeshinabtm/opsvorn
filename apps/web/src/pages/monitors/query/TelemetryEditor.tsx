// The telemetry part of the monitor form: the numbered steps for each telemetry type and the
// summary shown beside them.
import { CircleAlert, CircleDashed, ListChecks } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { describeMonitorCondition, groupNoun, monitorGroupBy, type GroupStatus, type QueryMonitorType, type TelemetryMonitorType, type TemplateState } from '@shared/monitorquery';
import type { TemplateInput } from '@shared/monitorquery-eval';
import { SectionCard } from '../../../components/data';
import { Badge } from '../../../components/ui';
import { useMonitorName } from '../../../lib/hooks';
import { CompositeEditor } from './CompositeEditor';
import { ConditionsStep, GroupingStep } from './Conditions';
import { ErrorTrackingEditor } from './ErrorTrackingEditor';
import { autoAlertGrouping, buildQueryConfig, buildTelemetryConfig, type Cfg, type CompositeDraft, type DraftIssue, type ErrorDraft, type QueryDraft } from './model';
import { NotifyStep, type TelemetryStepProps } from './NotifyMessage';
import { durationWords, EVAL_STATUS_META, Step } from './parts';
import { PreviewPanel, PreviewRangeControl } from './PreviewPanel';
import { QueryDefinition } from './QueryDefinition';

export type { TelemetryStepProps } from './NotifyMessage';

const QUERY_STEPS = { query: 1, conditions: 3, grouping: 4, notify: 5 } as const;

/** The form step (number) where an issue is fixed. */
export function issueStepNumber(type: TelemetryMonitorType, i: DraftIssue): number {
  if (type === 'composite') return i.step === 'notify' ? 3 : i.path[0] === 'expression' ? 2 : 1;
  if (type === 'error_tracking') return i.step === 'notify' ? 4 : i.step === 'conditions' ? 3 : 1;
  return QUERY_STEPS[i.step];
}

/** Scrolls to a step of the form. */
export function jumpToStep(n: number) {
  document.getElementById(`step-${n}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const DEFINE: Record<QueryMonitorType, { title: string; description: string; empty: string }> = {
  metric: {
    title: 'Define the metric',
    description: 'A metric query such as avg:system.cpu.user{env:prod} by {host}. Group it to watch each host, service or other tag separately; combine queries with a formula.',
    empty: 'Enter a metric query to see its recent values.',
  },
  log: {
    title: 'Define the log query',
    description: 'Count or measure the logs matching a search. Group by attributes to watch each value separately.',
    empty: 'Enter a log search to see its recent values.',
  },
  apm: {
    title: 'Define the span query',
    description: 'Count spans, or measure their latency or error rate, for a span search. Group by service, resource or any attribute.',
    empty: 'Enter a span search to see its recent values.',
  },
  event: {
    title: 'Define the event query',
    description: 'Count events using Events search terms such as kind:deployment or alert_type:error. Group by service, host or a tag.',
    empty: 'Enter an event search to see recent counts.',
  },
};

/** Which preview group best illustrates a message state. */
const STATE_GROUPS: Record<TemplateState, GroupStatus[]> = { alert: ['alert', 'warn'], warning: ['warn', 'alert'], recovery: ['ok'], no_data: ['no_data'] };

function QueryMonitorEditor(props: TelemetryStepProps) {
  const type = props.type as QueryMonitorType;
  const d = props.draft as unknown as QueryDraft;
  const { tele, issues } = props;
  const onChange = (next: QueryDraft) => props.onDraft(autoAlertGrouping(next) as unknown as Cfg);
  const groupBy = useMemo(() => monitorGroupBy(buildQueryConfig(d)), [d]);
  const preview = tele.query.data;
  const e = preview?.evaluation;
  const at = (step: DraftIssue['step']) => issues.filter((i) => i.step === step);
  const meta = DEFINE[type];

  const sample = (state: TemplateState): TemplateInput => {
    const groups = e?.groups ?? [];
    const g = STATE_GROUPS[state].map((s) => groups.find((x) => x.status === s)).find(Boolean) ?? (groupBy.length ? undefined : groups[0]);
    const placeholder = Object.fromEntries(groupBy.map((k) => [k, `<${k}>`]));
    const critical = d.thresholds.critical;
    const warning = d.thresholds.warning;
    const value = state === 'no_data' ? null : (g?.value ?? (state === 'warning' ? warning : critical) ?? Number.NaN);
    return {
      state,
      value,
      thresholds: { critical: critical ?? Number.NaN, warning },
      comparator: d.comparator,
      detection: d.detection,
      unit: preview?.unit ?? null,
      monitorName: props.name.trim() || props.suggestedName,
      monitorUrl: props.monitorUrl,
      label: g?.label ?? groupBy.map((k) => `${k}:<${k}>`).join(', '),
      group: g?.group ?? placeholder,
      windowSeconds: d.window,
      lastTriggeredAt: e?.at ?? null,
    };
  };

  return (
    <>
      <Step n={1} id="step-1" title={meta.title} description={meta.description}>
        <QueryDefinition type={type} draft={d} onChange={onChange} issues={at('query')} />
      </Step>
      <Step
        n={2}
        id="step-2"
        title="Preview"
        description="The evaluated query over the chosen range, with the alert thresholds, and what the monitor would do now."
        aside={<PreviewRangeControl tele={tele} />}
      >
        <PreviewPanel detection={d.detection} groupBy={groupBy} tele={tele} emptyHint={meta.empty} />
      </Step>
      <Step n={3} id="step-3" title="Set alert conditions" description="How the query is evaluated and the thresholds that trigger an alert or a warning.">
        <ConditionsStep draft={d} onChange={onChange} issues={at('conditions')} unit={preview?.unit} intervalSeconds={props.intervalSeconds} onInterval={props.onInterval} />
      </Step>
      <Step n={4} id="step-4" title="Alert grouping and missing data" description="One alert for the monitor or one per group, and what to do when data stops arriving.">
        <GroupingStep draft={d} onChange={onChange} issues={at('grouping')} groupBy={groupBy} groupCount={e ? e.total : null} />
      </Step>
      <NotifyStep {...props} n={5} groupBy={groupBy} sample={sample} />
    </>
  );
}

/** The numbered steps for a telemetry monitor type. */
export function TelemetryEditor(props: TelemetryStepProps) {
  if (props.type === 'error_tracking') return <ErrorTrackingEditor {...props} />;
  if (props.type === 'composite') return <CompositeEditor {...props} />;
  return <QueryMonitorEditor {...props} />;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li className="flex flex-col gap-0.5">
      <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</span>
      <span className="text-xs leading-relaxed text-zinc-200">{children}</span>
    </li>
  );
}

/** "One alert per host", "One alert for the monitor": how alerts are grouped. */
function grouping(type: TelemetryMonitorType, draft: Cfg, groupTotal: number | null): string {
  if (type === 'error_tracking') return 'One alert per issue';
  if (type === 'composite') return 'One alert for the composite';
  const d = draft as unknown as QueryDraft;
  const keys = monitorGroupBy(buildQueryConfig(d));
  if (!keys.length) return 'One alert for the monitor';
  const now = groupTotal !== null ? ` (${groupTotal} ${groupNoun(keys, groupTotal)} now)` : '';
  return d.multiAlert ? `One alert per ${groupNoun(keys, 1)}${now}` : `One alert while any ${groupNoun(keys, 1)} triggers${now}`;
}

/** The aside of the telemetry form: what the monitor will do, and what is left to fix. */
export function TelemetrySummary({
  type,
  draft,
  intervalSeconds,
  tele,
  issues,
  pending,
  notify,
}: {
  type: TelemetryMonitorType;
  draft: Cfg;
  intervalSeconds: number;
  tele: TelemetryStepProps['tele'];
  /** Problems shown in the form. */
  issues: DraftIssue[];
  /** Fields not filled in yet (shown as to-dos rather than errors). */
  pending: DraftIssue[];
  /** "page Payments on-call + 2 channels", or null when nobody is notified. */
  notify: string | null;
}) {
  const definitionIssues = [...issues, ...pending].filter((i) => i.step !== 'notify');
  const nameOf = useMonitorName(type === 'composite');
  const condition = useMemo(() => {
    if (definitionIssues.length) return null;
    try {
      return describeMonitorCondition(type, buildTelemetryConfig(type, draft), nameOf);
    } catch {
      return null;
    }
  }, [type, draft, definitionIssues.length, nameOf]);
  const preview = tele.query.data;
  const e = preview?.evaluation;
  const window = type === 'composite' ? null : (draft as unknown as QueryDraft | ErrorDraft).window;
  const composite = type === 'composite' ? (draft as unknown as CompositeDraft) : null;
  const todo = [...issues.map((i) => ({ ...i, missing: false })), ...pending];
  const seen = new Set<string>();
  const list = todo.filter((i) => (seen.has(i.message) ? false : (seen.add(i.message), true)));

  return (
    <SectionCard title="Summary" icon={<ListChecks />} bodyClassName="p-4">
      <ul className="flex flex-col gap-3.5" data-testid="telemetry-summary">
        <Row label="Alerts when">
          {condition ? (
            <span className="font-mono text-[11.5px] text-zinc-100" data-testid="summary-condition">
              {condition}
            </span>
          ) : (
            <span className="text-zinc-500">Finish the definition to see the condition.</span>
          )}
        </Row>
        <Row label="Evaluated">
          every {durationWords(intervalSeconds)}
          {window ? `, over the last ${durationWords(window)}` : ''}
          {composite && composite.monitors.length > 0 ? `, from ${composite.monitors.length} monitor${composite.monitors.length === 1 ? '' : 's'}` : ''}
        </Row>
        <Row label="Alerts">{grouping(type, draft, e ? e.total : null)}</Row>
        <Row label="Right now">
          {!tele.plan.config ? (
            <span className="text-zinc-500">No preview yet.</span>
          ) : !preview || !e ? (
            <span className="text-zinc-500">Evaluating…</span>
          ) : !tele.plan.evaluable ? (
            <span className="text-zinc-500">Set the alert threshold to see what would alert.</span>
          ) : (
            <span className="flex flex-col items-start gap-1">
              <Badge tone={EVAL_STATUS_META[e.status].tone}>{EVAL_STATUS_META[e.status].label}</Badge>
              {e.message && <span className="text-zinc-400">{e.message}</span>}
            </span>
          )}
        </Row>
        <Row label="On alert">{notify ?? <span className="text-amber-300">Nobody is notified: pick a service or a channel.</span>}</Row>
      </ul>
      {list.length > 0 && (
        <div className="mt-4 border-t border-zinc-800/70 pt-3" data-testid="summary-issues">
          <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Before saving</div>
          <ul className="flex flex-col gap-1">
            {list.map((i) => {
              const n = issueStepNumber(type, i);
              return (
                <li key={`${n}:${i.message}`}>
                  <button
                    type="button"
                    onClick={() => jumpToStep(n)}
                    className="group flex w-full cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-left text-xs transition-colors hover:bg-zinc-800/50"
                  >
                    {i.missing ? <CircleDashed className="mt-px size-3.5 shrink-0 text-zinc-500" /> : <CircleAlert className="mt-px size-3.5 shrink-0 text-rose-400" />}
                    <span className={i.missing ? 'flex-1 text-zinc-300' : 'flex-1 text-rose-200'}>{i.message}</span>
                    <span className="shrink-0 text-[11px] text-zinc-500 group-hover:text-zinc-300">Step {n}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </SectionCard>
  );
}
