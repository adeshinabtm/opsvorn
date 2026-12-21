// Processor defaults, checks and the per-type settings forms of the pipeline editor.
import { PROCESSOR_INFO, type PipelineProcessor, type PipelineSignal, type ProcessorType } from '@shared/pipelines';
import type { ReactNode } from 'react';
import { Checkbox, Field, FormGrid, Input, KeyValueEditor, NumberInput, SegmentedControl, TagInput } from '../../components/form';
import { QueryInput, queryProblem } from './common';

export const PROCESSOR_GROUPS: Array<{ label: string; description: string; types: ProcessorType[] }> = [
  { label: 'Reduce volume', description: 'Cut what you pay to index and forward', types: ['exclusion', 'dedupe', 'throttle'] },
  { label: 'Reshape', description: 'Change events before they are stored', types: ['add_fields', 'remove_fields', 'rename_field', 'truncate'] },
  { label: 'Derive', description: 'Keep the signal, drop the bulk', types: ['generate_metrics'] },
];

export function defaultProcessor(type: ProcessorType): PipelineProcessor {
  const base = { id: '', name: '', enabled: true, query: '' };
  switch (type) {
    case 'exclusion':
      return { ...base, type, keepPercent: 0, keepErrors: true, sampleBy: '' };
    case 'dedupe':
      return { ...base, type, fields: [], windowSeconds: 60 };
    case 'throttle':
      return { ...base, type, limit: 100, windowSeconds: 60, groupBy: ['service'] };
    case 'add_fields':
      return { ...base, type, tags: {}, attributes: {}, override: false };
    case 'remove_fields':
      return { ...base, type, fields: [] };
    case 'rename_field':
      return { ...base, type, from: '', to: '', keepSource: false, override: false };
    case 'truncate':
      return { ...base, type, maxMessageLength: 2048 };
    case 'generate_metrics':
      return { ...base, type, metric: '', measure: 'count', field: '', groupBy: ['service'] };
  }
}

const METRIC_NAME = /^[A-Za-z][A-Za-z0-9_.]*$/;

/** What blocks saving this processor (the server checks again). */
export function processorProblem(p: PipelineProcessor, signal: PipelineSignal): string | null {
  if (!PROCESSOR_INFO[p.type].signals.includes(signal)) return `${PROCESSOR_INFO[p.type].label} only applies to ${PROCESSOR_INFO[p.type].signals.join(' and ')}`;
  const q = queryProblem(p.query);
  if (q) return `Query: ${q}`;
  switch (p.type) {
    case 'exclusion':
      return Number.isFinite(p.keepPercent) && p.keepPercent >= 0 && p.keepPercent <= 100 ? null : 'Keep between 0 and 100%';
    case 'dedupe':
      return p.windowSeconds >= 1 && p.windowSeconds <= 86_400 ? null : 'The window is 1 second to 1 day';
    case 'throttle':
      if (!(p.windowSeconds >= 1 && p.windowSeconds <= 86_400)) return 'The window is 1 second to 1 day';
      return Number.isInteger(p.limit) && p.limit >= 0 ? null : 'Set how many events to let through';
    case 'add_fields':
      return Object.keys(p.tags).length || Object.keys(p.attributes).length ? null : 'Add at least one tag or attribute';
    case 'remove_fields':
      return p.fields.length ? null : 'List at least one field';
    case 'rename_field':
      if (!p.from.trim() || !p.to.trim()) return 'Choose the field to rename and its new name';
      return p.from.trim() === p.to.trim() ? 'The source and target are the same field' : null;
    case 'truncate':
      return p.maxMessageLength >= 16 ? null : 'Keep at least 16 characters';
    case 'generate_metrics':
      if (!p.metric.trim()) return 'Name the metric';
      if (!METRIC_NAME.test(p.metric.trim())) return 'Metric names start with a letter and use letters, digits, _ and .';
      return p.measure !== 'count' && !p.field.trim() ? `Choose the numeric field to ${p.measure === 'sum' ? 'sum' : 'measure'}` : null;
  }
}

/** Trims text settings the way the server stores them. */
export function cleanProcessor(p: PipelineProcessor): PipelineProcessor {
  const base = { ...p, name: p.name.trim(), query: p.query.trim() };
  switch (base.type) {
    case 'exclusion':
      return { ...base, sampleBy: base.sampleBy.trim() };
    case 'rename_field':
      return { ...base, from: base.from.trim(), to: base.to.trim() };
    case 'generate_metrics':
      return { ...base, metric: base.metric.trim(), field: base.field.trim() };
    default:
      return base;
  }
}

const QUERY_HINT: Record<ProcessorType, string> = {
  exclusion: 'Events matching this search are dropped (or sampled). Empty: every event in the pipeline.',
  dedupe: 'Only these events are deduplicated. Empty: every event in the pipeline.',
  throttle: 'Only these events count toward the limit. Empty: every event in the pipeline.',
  add_fields: 'Only these events get the fields. Empty: every event in the pipeline.',
  remove_fields: 'Only these events lose the fields. Empty: every event in the pipeline.',
  rename_field: 'Only these events are changed. Empty: every event in the pipeline.',
  truncate: 'Only these logs are truncated. Empty: every log in the pipeline.',
  generate_metrics: 'Only these events are counted. Empty: every event in the pipeline.',
};

const FIELD_SUGGESTIONS: Record<PipelineSignal, string[]> = {
  logs: ['service', 'host', 'env', 'source', 'status', 'message', '@http.status_code', '@http.method', '@http.route', '@error.kind', '@user.id', '@duration'],
  spans: ['service', 'resource', 'name', 'kind', 'status', 'env', '@http.status_code', '@http.method', '@http.route', '@db.system', '@error.type', 'duration'],
};

function Row({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-x-6 gap-y-2">{children}</div>;
}

/** Settings of one processor (the name and query first, then the type's own settings). */
export function ProcessorFields({ processor: p, signal, onChange }: { processor: PipelineProcessor; signal: PipelineSignal; onChange: (p: PipelineProcessor) => void }) {
  const set = <T extends PipelineProcessor>(patch: Partial<T>) => onChange({ ...p, ...patch } as PipelineProcessor);
  const suggestions = FIELD_SUGGESTIONS[signal];
  return (
    <div className="flex flex-col gap-4">
      <FormGrid>
        <Field label="Name" hint="Shown in the trace, metrics and version history.">
          <Input inputSize="sm" value={p.name} onChange={(e) => set({ name: e.target.value })} placeholder={PROCESSOR_INFO[p.type].label} maxLength={100} />
        </Field>
        <Field label="Only events matching" hint={QUERY_HINT[p.type]}>
          <QueryInput value={p.query} onChange={(query) => set({ query })} placeholder={signal === 'logs' ? 'e.g. status:debug' : 'e.g. resource:"GET /health"'} />
        </Field>
      </FormGrid>
      {p.type === 'exclusion' && (
        <>
          <FormGrid>
            <Field label="Keep" hint="0% drops every match. 1–99% keeps a stable sample. 100% keeps everything (pauses the filter).">
              <NumberInput inputSize="sm" value={p.keepPercent} onChange={(v) => set({ keepPercent: v ?? 0 })} min={0} max={100} step={1} suffix="%" />
            </Field>
            <Field
              label="Sample by"
              hint={signal === 'spans' ? 'Empty: the trace id, so sampled traces stay whole.' : 'Empty: the trace id when there is one, else the log content. Use a field (e.g. @user.id) to keep whole sessions.'}
            >
              <Input inputSize="sm" mono value={p.sampleBy} onChange={(e) => set({ sampleBy: e.target.value })} placeholder="trace id" disabled={p.keepPercent <= 0 || p.keepPercent >= 100} list="pipeline-field-suggestions" />
            </Field>
          </FormGrid>
          <Checkbox
            checked={p.keepErrors}
            onChange={(keepErrors) => set({ keepErrors })}
            label={signal === 'logs' ? 'Always keep error and critical logs' : 'Always keep spans with an error status'}
          />
        </>
      )}
      {p.type === 'dedupe' && (
        <FormGrid>
          <Field label="Compare fields" hint="Events with the same values are duplicates. Empty: the whole event (service, status and message).">
            <TagInput value={p.fields} onChange={(fields) => set({ fields })} placeholder="service, message…" suggestions={suggestions} max={20} />
          </Field>
          <Field label="Window" hint="A duplicate is dropped when the first copy was seen within this time.">
            <NumberInput inputSize="sm" value={p.windowSeconds} onChange={(v) => set({ windowSeconds: v ?? 60 })} min={1} max={86_400} suffix="seconds" />
          </Field>
        </FormGrid>
      )}
      {p.type === 'throttle' && (
        <FormGrid cols={3}>
          <Field label="Let through" hint="Events per window and group; the rest are dropped.">
            <NumberInput inputSize="sm" value={p.limit} onChange={(v) => set({ limit: v ?? 0 })} min={0} step={1} suffix="events" />
          </Field>
          <Field label="Window">
            <NumberInput inputSize="sm" value={p.windowSeconds} onChange={(v) => set({ windowSeconds: v ?? 60 })} min={1} max={86_400} suffix="seconds" />
          </Field>
          <Field label="Per group" hint="Up to 5 fields. Empty: one shared limit.">
            <TagInput value={p.groupBy} onChange={(groupBy) => set({ groupBy })} placeholder="service, host…" suggestions={suggestions} max={5} />
          </Field>
        </FormGrid>
      )}
      {p.type === 'add_fields' && (
        <>
          <FormGrid>
            <Field label="Tags" hint={signal === 'spans' ? 'Spans have no separate tags: these are set as span attributes.' : 'Searchable as key:value.'}>
              <KeyValueEditor value={p.tags} onChange={(tags) => set({ tags })} keyPlaceholder="team" valuePlaceholder="payments" addLabel="Add tag" />
            </Field>
            <Field label="Attributes" hint="Paths such as deploy.region; searchable as @path:value.">
              <KeyValueEditor value={p.attributes} onChange={(attributes) => set({ attributes })} keyPlaceholder="cost_center" valuePlaceholder="cc-1042" addLabel="Add attribute" />
            </Field>
          </FormGrid>
          <Checkbox checked={p.override} onChange={(override) => set({ override })} label="Replace values that are already set" />
        </>
      )}
      {p.type === 'remove_fields' && (
        <Field
          label="Fields to remove"
          required
          hint={signal === 'logs' ? 'Attributes (@http.headers), tags (team or tags.team), or host, env, source, trace_id, span_id.' : 'Span attributes (@http.request.header.cookie) or resource attributes.'}
        >
          <TagInput value={p.fields} onChange={(fields) => set({ fields })} placeholder="@http.headers, @kubernetes.labels…" suggestions={suggestions} max={50} />
        </Field>
      )}
      {p.type === 'rename_field' && (
        <>
          <FormGrid>
            <Field label="From" required>
              <Input inputSize="sm" mono value={p.from} onChange={(e) => set({ from: e.target.value })} placeholder="@usr.id" list="pipeline-field-suggestions" />
            </Field>
            <Field label="To" required>
              <Input inputSize="sm" mono value={p.to} onChange={(e) => set({ to: e.target.value })} placeholder="@user.id" list="pipeline-field-suggestions" />
            </Field>
          </FormGrid>
          <Row>
            <Checkbox checked={p.keepSource} onChange={(keepSource) => set({ keepSource })} label="Keep the original (copy)" />
            <Checkbox checked={p.override} onChange={(override) => set({ override })} label="Replace the target when it is already set" />
          </Row>
        </>
      )}
      {p.type === 'truncate' && (
        <FormGrid>
          <Field label="Maximum message length" hint="Longer messages are cut and end with …">
            <NumberInput inputSize="sm" value={p.maxMessageLength} onChange={(v) => set({ maxMessageLength: v ?? 2048 })} min={16} max={1_000_000} suffix="characters" />
          </Field>
        </FormGrid>
      )}
      {p.type === 'generate_metrics' && (
        <>
          <FormGrid>
            <Field label="Metric name" required hint="Written every 10 seconds, before later processors drop anything.">
              <Input inputSize="sm" mono value={p.metric} onChange={(e) => set({ metric: e.target.value })} placeholder={signal === 'logs' ? 'logs.checkout.errors' : 'spans.checkout.requests'} maxLength={200} />
            </Field>
            <Field label="Measure">
              <SegmentedControl
                size="sm"
                value={p.measure}
                onChange={(measure) => set({ measure })}
                options={[
                  { value: 'count', label: 'Count events' },
                  { value: 'sum', label: 'Sum a field' },
                  { value: 'distribution', label: 'Distribution' },
                ]}
              />
            </Field>
          </FormGrid>
          <FormGrid>
            {p.measure !== 'count' && (
              <Field label="Numeric field" required>
                <Input inputSize="sm" mono value={p.field} onChange={(e) => set({ field: e.target.value })} placeholder={signal === 'logs' ? '@duration' : 'duration'} list="pipeline-field-suggestions" />
              </Field>
            )}
            <Field label="Group by" hint="Up to 8 fields; each becomes a metric tag.">
              <TagInput value={p.groupBy} onChange={(groupBy) => set({ groupBy })} placeholder="service, status…" suggestions={suggestions} max={8} />
            </Field>
          </FormGrid>
          {METRIC_NAME.test(p.metric.trim()) && (
            <p className="text-xs text-zinc-500">
              Query it in metrics as{' '}
              <code className="rounded bg-zinc-900 px-1.5 py-px font-mono text-[11px] text-zinc-300">
                {p.measure === 'distribution' ? 'avg' : 'sum'}:{p.metric.trim()}
                {'{*}'}
                {p.groupBy.length ? ` by {${p.groupBy.map((g) => g.trim().replace(/^@/, '').replace(/^tags\./, '')).join(',')}}` : ''}
                {p.measure === 'distribution' ? '' : '.as_count()'}
              </code>
            </p>
          )}
        </>
      )}
      <datalist id="pipeline-field-suggestions">
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
    </div>
  );
}
