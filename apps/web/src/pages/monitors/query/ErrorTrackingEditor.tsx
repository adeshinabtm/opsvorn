// Error tracking monitors: which error issues to watch (a span search), what makes one alert (new,
// regressed or high impact), a preview of the issues that would alert now, and the window.
import { Flame, History, Sparkles } from 'lucide-react';
import { useMemo } from 'react';
import { ERROR_TRIGGER_LABELS, ERROR_TRIGGERS, type ErrorTrigger, type TemplateState } from '@shared/monitorquery';
import type { TemplateInput } from '@shared/monitorquery-eval';
import { tryParseSearch } from '@shared/search';
import { Field, NumberInput } from '../../../components/form';
import { Badge } from '../../../components/ui';
import { ErrorCaret } from '../../metrics/parts';
import { INTERVAL_PRESETS } from './Conditions';
import type { Cfg, ErrorDraft } from './model';
import { NotifyStep, type TelemetryStepProps } from './NotifyMessage';
import { codeInputClass, DurationSelect, IssueList, RadioCard, Step } from './parts';
import { EvaluationStatus, GroupsTable, PreviewError, PreviewPlaceholder, PreviewWarnings } from './PreviewPanel';

const DETECTION = { mode: 'threshold' } as const;
const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;
const WINDOWS = [5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 4 * HOUR, 12 * HOUR, DAY, 3 * DAY, 7 * DAY];

const TRIGGER_META: Record<ErrorTrigger, { icon: typeof Sparkles; description: string }> = {
  new_issue: { icon: Sparkles, description: 'An error is seen for the first time within the window.' },
  regression: { icon: History, description: 'A resolved issue starts happening again within the window.' },
  high_impact: { icon: Flame, description: 'An open issue occurs at least the set number of times within the window.' },
};

export function ErrorTrackingEditor(props: TelemetryStepProps) {
  const { tele, issues } = props;
  const d = props.draft as unknown as ErrorDraft;
  const set = (patch: Partial<ErrorDraft>) => props.onDraft({ ...d, ...patch } as unknown as Cfg);
  const parsed = useMemo(() => (d.query.trim() ? tryParseSearch(d.query) : null), [d.query]);
  const preview = tele.query.data;
  const e = preview?.evaluation;
  const queryIssues = issues.filter((i) => i.step === 'query' && i.path[0] !== 'query');
  const windowIssues = issues.filter((i) => i.step === 'conditions');
  const thresholdError = issues.find((i) => i.path[0] === 'threshold')?.message;

  const sample = (state: TemplateState): TemplateInput => {
    const groups = e?.groups ?? [];
    const g = groups.find((x) => x.status === (state === 'alert' ? 'alert' : 'ok')) ?? groups[0];
    return {
      state,
      value: g?.value ?? d.threshold ?? 1,
      thresholds: { critical: d.threshold ?? 1 },
      comparator: '>=',
      detection: DETECTION,
      unit: null,
      monitorName: props.name.trim() || props.suggestedName,
      monitorUrl: props.monitorUrl,
      label: g?.label ?? '<issue title>',
      group: g?.group ?? { issue: '<issue>', service: '<service>', env: '<env>' },
      windowSeconds: d.window,
      lastTriggeredAt: e?.at ?? null,
    };
  };

  return (
    <>
      <Step n={1} id="step-1" title="Choose the errors" description="Error issues group failing spans by service and error. Pick the issues to watch and what makes one alert.">
        <Field label="Issues from spans matching" hint={parsed?.error ? undefined : 'A span search such as service:checkout env:prod. Leave it empty to watch every service.'}>
          <input
            value={d.query}
            spellCheck={false}
            aria-label="Span search"
            aria-invalid={parsed?.error ? true : undefined}
            placeholder="service:checkout env:prod  (empty watches every service)"
            onChange={(ev) => set({ query: ev.target.value })}
            className={codeInputClass(Boolean(parsed?.error))}
          />
          {parsed?.error && <ErrorCaret text={d.query} position={parsed.error.position} error={parsed.error.message} />}
        </Field>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3" role="radiogroup" aria-label="Trigger">
          {ERROR_TRIGGERS.map((t) => {
            const Icon = TRIGGER_META[t].icon;
            return (
              <RadioCard
                key={t}
                testId={`trigger-${t}`}
                checked={d.trigger === t}
                onSelect={() => set({ trigger: t, threshold: t === 'high_impact' ? (d.threshold ?? 100) : d.threshold })}
                icon={<Icon />}
                title={ERROR_TRIGGER_LABELS[t]}
                description={TRIGGER_META[t].description}
              />
            );
          })}
        </div>
        {d.trigger === 'high_impact' && (
          <Field label="Alert at" required error={thresholdError} className="max-w-56">
            <NumberInput value={d.threshold} min={1} step={1} suffix="times" placeholder="Required" onChange={(threshold) => set({ threshold })} />
          </Field>
        )}
        <IssueList issues={queryIssues.filter((i) => i.path[0] !== 'threshold')} />
      </Step>

      <Step n={2} id="step-2" title="Preview" description="The issues that would alert if the monitor ran now. Each issue alerts, and recovers, on its own.">
        {!tele.plan.config ? (
          <PreviewPlaceholder blocked={tele.plan.blocked} empty="Choose the errors to see the matching issues." height={140} />
        ) : tele.query.isError && !tele.query.isFetching ? (
          <PreviewError error={tele.query.error} height={140} />
        ) : !preview || !e ? (
          <PreviewPlaceholder blocked={null} empty="Looking for matching issues…" height={140} />
        ) : (
          <div className="flex flex-col gap-3" data-testid="monitor-preview">
            <EvaluationStatus preview={preview} evaluable noun="issues" />
            <PreviewWarnings warnings={preview.warnings} />
            {e.groups.length > 0 ? (
              <GroupsTable
                groups={e.groups}
                total={e.total}
                detection={DETECTION}
                groupTitle="Issue"
                valueTitle="Occurrences"
                extra={(g) => (
                  <span className="flex justify-end gap-1">
                    <Badge tone="slate">{g.group.service}</Badge>
                    {g.group.env && <Badge tone="neutral">{g.group.env}</Badge>}
                  </span>
                )}
              />
            ) : (
              <p className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs text-zinc-500">No issue matches right now.</p>
            )}
          </div>
        )}
      </Step>

      <Step n={3} id="step-3" title="Evaluation" description="How far back each evaluation looks for issues, and how often it runs.">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Look back over" hint="Issues first seen, regressed or counted within this window" error={windowIssues[0]?.message}>
            <DurationSelect label="Look back over" value={d.window} presets={WINDOWS} onChange={(window) => set({ window })} className="w-full" invalid={windowIssues.length > 0} />
          </Field>
          <Field label="Evaluate every">
            <DurationSelect label="Evaluate every" value={props.intervalSeconds} presets={INTERVAL_PRESETS} onChange={props.onInterval} className="w-full" />
          </Field>
        </div>
      </Step>

      <NotifyStep {...props} n={4} groupBy={['issue', 'service', 'env']} sample={sample} />
    </>
  );
}
