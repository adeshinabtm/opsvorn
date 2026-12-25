// /generated-metrics/new and /generated-metrics/:id/edit: define a metric over logs, spans or RUM
// events, preview it on stored data, then save (optionally backfilling stored history).
import { AlertTriangle, Info, Play, RefreshCw, Sigma } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import {
  GENMETRIC_LIMITS,
  GENMETRIC_NAME_RE,
  GENMETRIC_OTHER,
  GENMETRIC_RUM_EVENTS,
  GENMETRIC_RUM_EVENT_LABELS,
  GENMETRIC_RUM_VITALS,
  GENMETRIC_RUM_VITAL_LABELS,
  GENMETRIC_SOURCES,
  GENMETRIC_SOURCE_LABELS,
  genMetricKind,
  genMetricTagKey,
  type GenMetricDefinition,
  type GenMetricFieldSuggestion,
  type GenMetricInput,
  type GenMetricMeasure,
  type GenMetricMeasureType,
  type GenMetricPreviewResult,
  type GenMetricRumEvent,
  type GenMetricRumVital,
  type GenMetricSource,
} from '@shared/genmetrics';
import { COMMON_METRIC_UNITS, formatMetricValue } from '@shared/metrics';
import { tryParseSearch } from '@shared/search';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, FormGrid, FormSection, Input, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, ButtonLink, Card, IconButton, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatCompact, formatNumber, pluralize, countOf } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { ErrorCaret, useChartScale } from '../metrics/parts';
import { genMetricKeys, genMetricsApi, useGenMetric, useGenMetricFields, useGenMetricPreview, type GenMetricShape } from './api';
import { GroupByPicker, QueryBox } from './fieldsui';
import { BACKFILL_CHOICES, BACKFILL_NOTE, Notice, SOURCE_ICONS } from './parts';

interface Draft {
  name: string;
  source: GenMetricSource;
  query: string;
  type: GenMetricMeasureType;
  field: string;
  percentiles: boolean;
  entryOnly: boolean;
  rumEvent: GenMetricRumEvent;
  includeSynthetic: boolean;
  groupBy: string[];
  unit: string;
  description: string;
  owner: string;
  enabled: boolean;
  cardinalityLimit: number;
}

const DEFAULT_GROUP_BY: Record<GenMetricSource, string[]> = { logs: ['service'], spans: ['service'], rum: ['app'] };

const MEASURE_LABELS: Record<GenMetricMeasureType, string> = { count: 'Count', errors: 'Error count', distribution: 'Distribution' };

const PREVIEW_WINDOWS = [
  { value: '15m', label: '15m', ms: 15 * 60_000 },
  { value: '1h', label: '1h', ms: 3_600_000 },
  { value: '4h', label: '4h', ms: 4 * 3_600_000 },
  { value: '24h', label: '24h', ms: 24 * 3_600_000 },
] as const;
type PreviewWindow = (typeof PREVIEW_WINDOWS)[number]['value'];

const NAME_PLACEHOLDER: Record<GenMetricSource, string> = { logs: 'shop.checkout.errors', spans: 'shop.payment.latency', rum: 'shop.rum.lcp' };

const isRumEvent = (v: string | null): v is GenMetricRumEvent => (GENMETRIC_RUM_EVENTS as readonly string[]).includes(v ?? '');
const isSource = (v: string | null): v is GenMetricSource => (GENMETRIC_SOURCES as readonly string[]).includes(v ?? '');

/** Measures a source offers (RUM sessions and errors have nothing numeric to measure). */
function measureTypes(source: GenMetricSource, rumEvent: GenMetricRumEvent): GenMetricMeasureType[] {
  if (source === 'spans') return ['count', 'errors', 'distribution'];
  if (source === 'rum' && (rumEvent === 'session' || rumEvent === 'error')) return ['count'];
  return ['count', 'distribution'];
}

/** The field a new distribution measures by default. */
function defaultField(source: GenMetricSource, rumEvent: GenMetricRumEvent, fields: GenMetricFieldSuggestion[]): string {
  if (source === 'spans') return 'duration';
  if (source === 'rum') return rumEvent === 'view' ? 'lcp' : 'duration';
  return fields.find((f) => f.numeric && f.kind === 'attribute')?.field ?? '';
}

function defaultUnit(d: Pick<Draft, 'source' | 'type' | 'field'>): string {
  if (d.type === 'errors') return 'error';
  if (d.type !== 'distribution') return '';
  const f = d.field.trim();
  if (f === 'duration' || f === '@duration' || (d.source === 'rum' && f !== 'cls' && (GENMETRIC_RUM_VITALS as readonly string[]).includes(f))) return 'millisecond';
  return '';
}

function draftFrom(def: GenMetricDefinition | undefined, params: URLSearchParams): Draft {
  if (def) {
    return {
      name: def.name,
      source: def.source,
      query: def.query,
      type: def.measure.type,
      field: def.measure.field ?? '',
      percentiles: def.measure.percentiles !== false,
      entryOnly: !!def.measure.entryOnly,
      rumEvent: def.measure.rumEvent ?? 'view',
      includeSynthetic: !!def.measure.includeSynthetic,
      groupBy: def.groupBy,
      unit: def.unit ?? '',
      description: def.description ?? '',
      owner: def.owner ?? '',
      enabled: def.enabled,
      cardinalityLimit: def.cardinalityLimit,
    };
  }
  const source = isSource(params.get('source')) ? (params.get('source') as GenMetricSource) : 'logs';
  const rumEvent = isRumEvent(params.get('rumEvent')) ? (params.get('rumEvent') as GenMetricRumEvent) : 'view';
  const wanted = params.get('measure') as GenMetricMeasureType | null;
  const type = wanted && measureTypes(source, rumEvent).includes(wanted) ? wanted : source === 'rum' && rumEvent === 'view' && !params.get('measure') ? 'distribution' : 'count';
  const field = type === 'distribution' ? (params.get('field') ?? defaultField(source, rumEvent, [])) : '';
  const groupBy = params.get('groupBy') !== null ? (params.get('groupBy') ?? '').split(',').filter(Boolean) : DEFAULT_GROUP_BY[source];
  const d: Draft = {
    name: params.get('name') ?? '',
    source,
    query: params.get('query') ?? '',
    type,
    field,
    percentiles: true,
    entryOnly: params.get('entryOnly') === '1',
    rumEvent,
    includeSynthetic: params.get('includeSynthetic') === '1',
    groupBy: source === 'rum' && rumEvent === 'view' && params.get('groupBy') === null ? ['app', 'view.name'] : groupBy,
    unit: '',
    description: '',
    owner: '',
    enabled: true,
    cardinalityLimit: GENMETRIC_LIMITS.defaultCardinality,
  };
  d.unit = defaultUnit(d);
  return d;
}

function measureOf(d: Draft): GenMetricMeasure {
  const m: GenMetricMeasure = { type: d.type };
  if (d.type === 'distribution') {
    m.field = d.field.trim();
    m.percentiles = d.percentiles;
  }
  if (d.source === 'spans') m.entryOnly = d.entryOnly;
  if (d.source === 'rum') {
    m.rumEvent = d.rumEvent;
    m.includeSynthetic = d.includeSynthetic;
  }
  return m;
}

function shapeOf(d: Draft): GenMetricShape {
  return { source: d.source, query: d.query.trim(), measure: measureOf(d), groupBy: d.groupBy, cardinalityLimit: d.cardinalityLimit };
}

interface Problems {
  name?: string;
  query?: { message: string; position: number };
  field?: string;
  limit?: string;
}

function validate(d: Draft, editing: boolean): Problems {
  const p: Problems = {};
  const name = d.name.trim();
  if (!editing) {
    if (!name) p.name = 'Name the metric, for example shop.checkout.errors';
    else if (!GENMETRIC_NAME_RE.test(name)) p.name = 'Use letters, digits and underscores in dot-separated parts, starting with a letter';
    else if (/^opsvorn\./i.test(name)) p.name = 'Names starting with "opsvorn." are reserved for built-in metrics';
  }
  const parsed = tryParseSearch(d.query);
  if (parsed.error) p.query = { message: parsed.error.message, position: parsed.error.position };
  if (d.type === 'distribution' && !d.field.trim()) p.field = 'Choose the numeric field to measure';
  if (!Number.isInteger(d.cardinalityLimit) || d.cardinalityLimit < 1 || d.cardinalityLimit > GENMETRIC_LIMITS.maxCardinality) {
    p.limit = `Between 1 and ${formatNumber(GENMETRIC_LIMITS.maxCardinality)}`;
  }
  return p;
}

export default function GenMetricEditor() {
  const { id } = useParams();
  const existing = useGenMetric(id);
  if (id && existing.isLoading) return <LoadingState />;
  if (id && existing.error) return <ErrorState error={existing.error} onRetry={() => void existing.refetch()} />;
  return <EditorForm key={id ?? 'new'} existing={existing.data?.metric} />;
}

function EditorForm({ existing }: { existing?: GenMetricDefinition }) {
  const editing = Boolean(existing);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [d, setDraft] = useState<Draft>(() => draftFrom(existing, params));
  const [unitTouched, setUnitTouched] = useState(editing);
  const [submitted, setSubmitted] = useState(false);
  const [backfillHours, setBackfillHours] = useState('24');
  const [previewOn, setPreviewOn] = useState(editing || params.has('query') || params.has('source'));
  const [windowKey, setWindowKey] = useState<PreviewWindow>('15m');
  useDocumentTitle(editing ? `Edit ${existing!.name}` : 'New generated metric');

  const fields = useGenMetricFields(d.source, d.source === 'rum' ? d.rumEvent : null);
  const suggestions = useMemo(() => fields.data?.fields ?? [], [fields.data]);
  const sampled = fields.data?.sampled ?? 0;
  const numericFields = useMemo(() => suggestions.filter((f) => f.numeric).map((f) => f.field), [suggestions]);

  const update = (patch: Partial<Draft>) =>
    setDraft((prev) => {
      const next = { ...prev, ...patch };
      if (!unitTouched && !editing) next.unit = defaultUnit(next);
      return next;
    });

  const kindLocked = editing ? genMetricKind({ type: existing!.measure.type }) : null;
  const typeOptions = measureTypes(d.source, d.rumEvent).filter((t) => !kindLocked || genMetricKind({ type: t }) === kindLocked);

  const setSource = (source: GenMetricSource) => {
    if (source === d.source) return;
    const types = measureTypes(source, d.rumEvent);
    const type = types.includes(d.type) ? d.type : 'count';
    const sameDefault = JSON.stringify(d.groupBy) === JSON.stringify(DEFAULT_GROUP_BY[d.source]) || !d.groupBy.length;
    update({
      source,
      type,
      field: type === 'distribution' ? defaultField(source, d.rumEvent, []) : '',
      groupBy: sameDefault ? DEFAULT_GROUP_BY[source] : d.groupBy,
    });
  };
  const setType = (type: GenMetricMeasureType) => update({ type, field: type === 'distribution' ? d.field || defaultField(d.source, d.rumEvent, suggestions) : d.field });
  const setRumEvent = (rumEvent: GenMetricRumEvent) => {
    const types = measureTypes('rum', rumEvent);
    const type = types.includes(d.type) ? d.type : 'count';
    const keepField = type === 'distribution' && ((rumEvent === 'view') === (GENMETRIC_RUM_VITALS as readonly string[]).includes(d.field));
    update({
      rumEvent,
      type,
      field: type === 'distribution' ? (keepField ? d.field : defaultField('rum', rumEvent, [])) : '',
      groupBy: rumEvent === 'session' ? d.groupBy.filter((g) => !g.startsWith('view') && !g.startsWith('@')) : d.groupBy,
    });
  };

  const problems = validate(d, editing);
  const shapeProblem = Boolean(problems.query || problems.field || problems.limit);
  const shapeKey = JSON.stringify(shapeOf(d));
  const debouncedKey = useDebounced(shapeKey, 600);
  const windowMs = PREVIEW_WINDOWS.find((w) => w.value === windowKey)!.ms;
  const previewReq = useMemo(
    () => (previewOn && !shapeProblem ? { ...(JSON.parse(debouncedKey) as GenMetricShape), windowMs } : null),
    [previewOn, shapeProblem, debouncedKey, windowMs],
  );
  const preview = useGenMetricPreview(previewReq);
  const stale = shapeKey !== debouncedKey || preview.isFetching;

  const shapeChanged = editing && JSON.stringify(shapeOf(draftFrom(existing, params))) !== shapeKey;

  const save = useAction(
    async (): Promise<{ id: string; shapeChanged: boolean }> => {
      const shape = shapeOf(d);
      const details = {
        unit: d.unit.trim() || null,
        description: d.description.trim() || null,
        owner: d.owner.trim() || null,
        enabled: d.enabled,
      };
      if (editing) {
        const r = await genMetricsApi.update(existing!.id, { ...shape, ...details });
        return { id: r.id, shapeChanged: r.shapeChanged };
      }
      const input: GenMetricInput = { name: d.name.trim(), ...shape, ...details };
      const hours = Number(backfillHours);
      const r = await genMetricsApi.create({ ...input, backfill: hours > 0 ? { hours } : null });
      return { id: r.id, shapeChanged: false };
    },
    {
      invalidate: [genMetricKeys.all, ['metrics']],
      silent: true,
      onSuccess: (r) => {
        if (!editing) toast.success(Number(backfillHours) > 0 ? `Created ${d.name.trim()}; backfilling stored history` : `Created ${d.name.trim()}`);
        else if (r.shapeChanged) toast.success('Saved. New series start now; earlier points keep the previous definition');
        else toast.success('Saved');
        navigate(`/generated-metrics/${r.id}`);
      },
    },
  );

  const submit = () => {
    setSubmitted(true);
    if (Object.keys(problems).length) return;
    save.mutate();
  };

  const show = (k: 'name' | 'field' | 'limit') => (submitted ? problems[k] : undefined);
  const backTo = editing ? `/generated-metrics/${existing!.id}` : '/generated-metrics';

  return (
    <>
      <PageHeader
        back={{ to: backTo, label: editing ? existing!.name : 'Generated metrics' }}
        icon={<Sigma />}
        title={editing ? `Edit ${existing!.name}` : 'New generated metric'}
        description="Opsvorn counts every matching event as it is ingested — before exclusion filters drop logs and before sampling drops spans — so the metric stays exact even for data you never store."
      />
      <form
        noValidate
        className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,30rem)]"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Card className="p-5">
          <FormSection title="Source and filter" description="Which events to count. Leave the filter empty to count everything from the source.">
            <Field label="Source">
              {editing ? (
                <div className="flex items-center gap-2 text-[13px] text-zinc-300 [&_svg]:size-4 [&_svg]:text-zinc-500">
                  {SOURCE_ICONS[d.source]}
                  {GENMETRIC_SOURCE_LABELS[d.source]}
                  <span className="text-xs text-zinc-500">· fixed after creation</span>
                </div>
              ) : (
                <SegmentedControl<GenMetricSource>
                  value={d.source}
                  onChange={setSource}
                  options={GENMETRIC_SOURCES.map((s) => ({ value: s, label: s === 'spans' ? 'Spans (APM)' : GENMETRIC_SOURCE_LABELS[s], icon: SOURCE_ICONS[s] }))}
                />
              )}
            </Field>
            {d.source === 'rum' && (
              <FormGrid>
                <Field label="RUM events" hint={d.rumEvent === 'view' ? 'A view is counted when it starts; its vitals are measured as they arrive.' : undefined}>
                  <Select
                    value={d.rumEvent}
                    onChange={(e) => setRumEvent(e.target.value as GenMetricRumEvent)}
                    options={GENMETRIC_RUM_EVENTS.map((e) => ({ value: e, label: GENMETRIC_RUM_EVENT_LABELS[e] }))}
                  />
                </Field>
                <Field label="Synthetic traffic" hint="Browser tests and known bots.">
                  <Checkbox checked={d.includeSynthetic} onChange={(v) => update({ includeSynthetic: v })} label="Include synthetic sessions" />
                </Field>
              </FormGrid>
            )}
            <Field
              label="Filter"
              htmlFor="genmetric-query"
              aside={fields.isFetching ? <Spinner className="size-3" /> : sampled ? <span className="text-[11px] text-zinc-600">fields from {pluralize(sampled, 'recent event')}</span> : null}
            >
              <QueryBox
                id="genmetric-query"
                value={d.query}
                onChange={(query) => update({ query })}
                fields={suggestions}
                sampled={sampled}
                invalid={Boolean(problems.query)}
                placeholder={d.source === 'logs' ? 'service:checkout status:error' : d.source === 'spans' ? 'service:payments @http.status_code:>=500' : 'app:shop view.name:/checkout'}
              />
              {problems.query ? (
                <ErrorCaret text={d.query} position={problems.query.position} error={problems.query.message} />
              ) : (
                <p className="text-xs text-zinc-500">
                  Search syntax as in the {d.source === 'logs' ? 'log' : d.source === 'spans' ? 'trace' : 'RUM'} explorer: <code className="text-zinc-400">field:value</code>, <code className="text-zinc-400">-field:value</code>,{' '}
                  <code className="text-zinc-400">@attr:&gt;=500</code>, <code className="text-zinc-400">OR</code>, wildcards and free text.
                </p>
              )}
            </Field>
          </FormSection>

          <FormSection title="Measure" description="Count matching events, or record a numeric field as a distribution you can query with avg, max and p50 to p99.">
            {typeOptions.length > 1 ? (
              <SegmentedControl<GenMetricMeasureType> value={d.type} onChange={setType} options={typeOptions.map((t) => ({ value: t, label: MEASURE_LABELS[t] }))} />
            ) : (
              <div className="text-[13px] text-zinc-300">
                {MEASURE_LABELS[d.type]}
                {kindLocked && <span className="ml-1.5 text-xs text-zinc-500">· a {kindLocked} metric stays a {kindLocked}; create a new metric to measure something else</span>}
              </div>
            )}
            {d.type === 'errors' && <p className="text-xs text-zinc-500">Counts spans with an error status, so you can divide by a count of all spans for an error rate.</p>}
            {d.type === 'distribution' && (
              <FormGrid>
                <Field label="Field" required error={show('field')} hint={fieldHint(d)}>
                  {d.source === 'rum' && d.rumEvent === 'view' ? (
                    <Select
                      value={d.field}
                      onChange={(e) => update({ field: e.target.value })}
                      options={GENMETRIC_RUM_VITALS.map((v) => ({ value: v, label: v === 'loading_time' ? GENMETRIC_RUM_VITAL_LABELS[v] : v.toUpperCase() }))}
                    />
                  ) : (
                    <>
                      <Input
                        mono
                        list="genmetric-numeric-fields"
                        value={d.field}
                        placeholder={d.source === 'logs' ? '@duration' : 'duration'}
                        onChange={(e) => update({ field: e.target.value })}
                      />
                      <datalist id="genmetric-numeric-fields">
                        {[...(d.source === 'logs' ? [] : ['duration']), ...numericFields.filter((f) => f !== 'duration' && f.startsWith('@'))].map((f) => (
                          <option key={f} value={f} />
                        ))}
                      </datalist>
                    </>
                  )}
                </Field>
                <Field label="Percentiles">
                  <Toggle
                    checked={d.percentiles}
                    onChange={(v) => update({ percentiles: v })}
                    label="Keep p50 to p99"
                    description={d.percentiles ? 'Stores a sketch per series and interval.' : 'Only avg, sum, min, max and count.'}
                  />
                </Field>
              </FormGrid>
            )}
            {d.source === 'spans' && (
              <Checkbox
                checked={d.entryOnly}
                onChange={(v) => update({ entryOnly: v })}
                label={
                  <>
                    Entry spans only <span className="text-zinc-500">— the first span of each service in a trace (its requests), not every internal call</span>
                  </>
                }
              />
            )}
          </FormSection>

          <FormSection
            title="Group by"
            description={
              <>
                Tags to keep. Each distinct combination of values is one series. Events missing a field are tagged <code>n/a</code>.
              </>
            }
          >
            <GroupByPicker value={d.groupBy} onChange={(groupBy) => update({ groupBy })} fields={suggestions} sampled={sampled} max={GENMETRIC_LIMITS.maxGroupBy} />
            <Field
              label="Cardinality limit"
              error={show('limit')}
              hint={
                <>
                  Most series kept per hour. Beyond it, new combinations are folded into a single <code className="text-zinc-400">{GENMETRIC_OTHER}</code> series, so a noisy tag can never blow up your metric bill.
                </>
              }
            >
              <NumberInput className="w-40" value={d.cardinalityLimit} min={1} max={GENMETRIC_LIMITS.maxCardinality} suffix="series" onChange={(v) => update({ cardinalityLimit: v ?? 0 })} />
            </Field>
          </FormSection>

          <FormSection title="Name and details" description="The metric appears in the metrics explorer, dashboards and monitors under this name.">
            <Field label="Metric name" required htmlFor="genmetric-name" error={show('name')} hint={editing ? 'Names are fixed after creation.' : 'Dot-separated, for example shop.checkout.errors.'}>
              <Input
                id="genmetric-name"
                mono
                value={d.name}
                disabled={editing}
                placeholder={NAME_PLACEHOLDER[d.source]}
                aria-invalid={Boolean(show('name'))}
                onChange={(e) => update({ name: e.target.value })}
              />
            </Field>
            <FormGrid>
              <Field label="Unit" hint="Shown on charts and monitors.">
                <Input
                  list="genmetric-units"
                  value={d.unit}
                  placeholder="none"
                  onChange={(e) => {
                    setUnitTouched(true);
                    update({ unit: e.target.value });
                  }}
                />
                <datalist id="genmetric-units">
                  {COMMON_METRIC_UNITS.map((u) => (
                    <option key={u} value={u} />
                  ))}
                </datalist>
              </Field>
              <Field label="Owner" hint="A team or person to ask about this metric.">
                <Input value={d.owner} placeholder="team-checkout" onChange={(e) => update({ owner: e.target.value })} />
              </Field>
            </FormGrid>
            <Field label="Description">
              <Textarea rows={2} value={d.description} maxLength={GENMETRIC_LIMITS.maxDescription} placeholder="What this metric counts and why" onChange={(e) => update({ description: e.target.value })} />
            </Field>
            <Toggle checked={d.enabled} onChange={(v) => update({ enabled: v })} label="Enabled" description={d.enabled ? 'Counts every matching event as it is ingested.' : 'Saved without counting; enable it later.'} />
          </FormSection>

          {!editing && (
            <FormSection title="Backfill" description="Recompute the metric from data Opsvorn already stores, so charts and monitors have history from day one.">
              <Field label="History" hint={BACKFILL_NOTE}>
                <Select className="w-56" value={backfillHours} onChange={(e) => setBackfillHours(e.target.value)} options={BACKFILL_CHOICES} />
              </Field>
            </FormSection>
          )}

          {shapeChanged && (
            <Notice tone="amber" icon={<AlertTriangle />} className="mb-4">
              Changing the filter, measure or group-by applies from the moment you save: new points follow the new definition while earlier points keep the old one and are not recomputed.
              {(existing?.backfill.state === 'pending' || existing?.backfill.state === 'running') && ' The running backfill stops.'}
            </Notice>
          )}
          {save.error && (
            <Notice tone="rose" icon={<AlertTriangle />} className="mb-4">
              {errorMessage(save.error)}
            </Notice>
          )}
          <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 pt-4">
            {submitted && Object.keys(problems).length > 0 && <span className="mr-auto text-xs text-rose-300">Fix the highlighted fields to save.</span>}
            <ButtonLink to={backTo} variant="ghost">
              Cancel
            </ButtonLink>
            <Button type="submit" variant="primary" loading={save.isPending}>
              {editing ? 'Save changes' : 'Create metric'}
            </Button>
          </div>
        </Card>

        <div className="xl:sticky xl:top-4">
          <PreviewCard
            draft={d}
            on={previewOn}
            onStart={() => setPreviewOn(true)}
            windowKey={windowKey}
            onWindow={setWindowKey}
            problem={shapeProblem}
            result={preview.data ?? null}
            loading={preview.isLoading}
            error={preview.error}
            stale={stale}
            onRefresh={() => void preview.refetch()}
          />
        </div>
      </form>
    </>
  );
}

function fieldHint(d: Draft): ReactNode {
  if (d.source === 'rum') {
    if (d.rumEvent !== 'view') return 'Duration in milliseconds, or a numeric @attribute.';
    const vital = GENMETRIC_RUM_VITAL_LABELS[d.field as GenMetricRumVital];
    return `${vital ? `${vital}, measured` : 'Measured'} once per view, when the browser reports it.`;
  }
  if (d.source === 'spans') return 'duration (milliseconds) or a numeric span attribute such as @db.rows.';
  return 'A numeric log attribute such as @duration or @http.response_bytes.';
}

// ---------------------------------------------------------------- preview

function PreviewCard({
  draft,
  on,
  onStart,
  windowKey,
  onWindow,
  problem,
  result,
  loading,
  error,
  stale,
  onRefresh,
}: {
  draft: Draft;
  on: boolean;
  onStart: () => void;
  windowKey: PreviewWindow;
  onWindow: (w: PreviewWindow) => void;
  problem: boolean;
  result: GenMetricPreviewResult | null;
  loading: boolean;
  error: Error | null;
  stale: boolean;
  onRefresh: () => void;
}) {
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">Preview</h3>
          <p className="text-[11px] text-zinc-500">On stored {draft.source === 'rum' ? 'RUM events' : draft.source}, before you save</p>
        </div>
        {on && (
          <div className="ml-auto flex items-center gap-1.5">
            {stale && result && <Spinner className="size-3 text-zinc-500" />}
            <SegmentedControl<PreviewWindow> size="sm" value={windowKey} onChange={onWindow} options={PREVIEW_WINDOWS.map((w) => ({ value: w.value, label: w.label }))} />
            <IconButton label="Refresh preview" size="sm" variant="ghost" onClick={onRefresh}>
              <RefreshCw />
            </IconButton>
          </div>
        )}
      </div>
      <div className="p-4">
        {!on ? (
          <EmptyState
            compact
            icon={<Play />}
            title="Test this metric on real data"
            description="See the values it would have produced over recent stored events, how many series it would create and its largest groups."
            action={
              <Button variant="secondary" icon={<Play />} onClick={onStart}>
                Preview the last 15 minutes
              </Button>
            }
          />
        ) : problem ? (
          <EmptyState compact icon={<Info />} title="Fix the definition to preview" description="The preview runs as soon as the filter parses and the measured field is set." />
        ) : error && !result ? (
          <Notice tone="rose" icon={<AlertTriangle />}>
            {errorMessage(error)}
          </Notice>
        ) : loading || !result ? (
          <LoadingState label="Reading stored events…" />
        ) : (
          <PreviewBody draft={draft} result={result} error={error} />
        )}
      </div>
    </Card>
  );
}

function PreviewBody({ draft, result, error }: { draft: Draft; result: GenMetricPreviewResult; error: Error | null }) {
  const dist = draft.type === 'distribution';
  const unit = draft.unit.trim() || null;
  const label = dist ? (draft.percentiles ? 'p95' : 'avg') : draft.type === 'errors' ? 'Errors' : 'Count';
  const raw = useMemo(() => [{ key: 'v', label, points: result.points.map((p): [number, number | null] => [p.t, p.value]) }], [result, label]);
  const { series, format } = useChartScale(raw, dist ? unit : null);
  // `format` expects chart-scaled values; stats and groups carry raw values in the metric's unit.
  const valueFormat = (v: number | null | undefined) => (v === null || v === undefined ? '—' : dist ? formatMetricValue(v, unit) : formatCompact(v));
  // A line hides a bucket whose neighbours are empty, which sparse distributions (a few views) are made of.
  const isolated = result.points.some((p, i) => p.value !== null && (result.points[i - 1]?.value ?? null) === null && (result.points[i + 1]?.value ?? null) === null);
  const tagKeys = draft.groupBy.map(genMetricTagKey);
  const limit = draft.cardinalityLimit;
  const ratio = limit > 0 ? Math.min(1, result.estimatedSeries / limit) : 0;
  const s = result.summary;

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <Notice tone="rose" icon={<AlertTriangle />}>
          {errorMessage(error)}
        </Notice>
      )}
      <div className="grid grid-cols-3 gap-3">
        <MiniStat label="Matching events" value={formatCompact(result.events)} sub={`${formatCompact(result.scanned)} read`} />
        <MiniStat label="Series per hour" value={formatNumber(result.estimatedSeries)} sub={`limit ${formatNumber(limit)}`} tone={result.overLimit ? 'amber' : undefined}>
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800">
            <div className={result.overLimit ? 'h-full bg-amber-400' : 'h-full bg-accent-400'} style={{ width: `${Math.max(2, ratio * 100)}%` }} />
          </div>
        </MiniStat>
        {dist ? (
          <MiniStat label={draft.percentiles ? 'p95' : 'Average'} value={valueFormat(draft.percentiles ? s?.p95 : s && s.count ? s.sum / s.count : null)} sub={s ? countOf(s.count, 'value') : 'no values'} />
        ) : (
          <MiniStat label="Per minute" value={formatCompact(result.events / Math.max(1, (result.to - result.from) / 60_000))} sub="average" />
        )}
      </div>
      <TimeseriesChart
        series={series}
        type={dist && !isolated ? 'line' : 'bars'}
        height={170}
        from={result.from}
        to={result.to}
        format={dist ? format : formatCompact}
        legend="none"
        emptyLabel="No matching events in this window"
      />
      {result.overLimit && (
        <Notice tone="amber" icon={<AlertTriangle />}>
          About {formatNumber(result.estimatedSeries)} series per hour, above the limit of {formatNumber(limit)}: groups beyond it would be folded into <code>{GENMETRIC_OTHER}</code>. Drop a high-cardinality field (ids, URLs) or raise the limit.
        </Notice>
      )}
      {result.partial && (
        <Notice tone="sky" icon={<Info />}>
          The preview stopped after reading {pluralize(result.scanned, 'event')}, so it covers the most recent part of the window only. Saved metrics count every event.
        </Notice>
      )}
      {dist && s && s.count > 0 && (
        <div className="grid grid-cols-6 gap-px overflow-hidden rounded-lg border border-zinc-800 bg-zinc-800 text-center">
          {(
            [
              ['min', s.min],
              ['p50', s.p50],
              ['p95', s.p95],
              ['p99', s.p99],
              ['max', s.max],
              ['avg', s.sum / s.count],
            ] as const
          ).map(([k, v]) => (
            <div key={k} className="bg-zinc-950/60 px-1 py-1.5">
              <div className="text-[10px] tracking-wide text-zinc-500 uppercase">{k}</div>
              <div className="truncate font-mono text-[11px] text-zinc-200 tabular-nums">{valueFormat(v)}</div>
            </div>
          ))}
        </div>
      )}
      {tagKeys.length > 0 && result.topGroups.length > 0 && (
        <div>
          <div className="mb-1.5 flex items-baseline justify-between">
            <h4 className="text-xs font-medium text-zinc-300">Largest groups</h4>
            <span className="text-[11px] text-zinc-500">{pluralize(result.topGroups.length, 'group')} shown</span>
          </div>
          <div className="max-h-64 overflow-y-auto rounded-lg border border-zinc-800">
            <Table>
              <THead>
                {tagKeys.map((k) => (
                  <TH key={k} className="font-mono normal-case">
                    {k}
                  </TH>
                ))}
                <TH className="text-right">{dist ? label : 'Count'}</TH>
                {dist && <TH className="text-right">Events</TH>}
              </THead>
              <tbody>
                {result.topGroups.map((g, i) => (
                  <TR key={i}>
                    {tagKeys.map((k) => (
                      <TD key={k} className="max-w-40 truncate font-mono text-[11px] text-zinc-300" title={g.tags[k]}>
                        {g.tags[k] ?? '—'}
                      </TD>
                    ))}
                    <TD className="text-right font-mono text-[11px] text-zinc-200 tabular-nums">{dist ? valueFormat(g.value) : formatNumber(g.value)}</TD>
                    {dist && <TD className="text-right font-mono text-[11px] text-zinc-400 tabular-nums">{formatNumber(g.events)}</TD>}
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        </div>
      )}
      <p className="text-[11px] leading-relaxed text-zinc-600">
        {draft.source === 'logs'
          ? 'The preview reads stored logs. Once saved, logs your exclusion filters drop are counted too, so live values can be higher.'
          : draft.source === 'spans'
            ? 'The preview reads stored spans, weighted by their sampling rate. Once saved, every span is counted before sampling.'
            : 'The preview reads stored RUM events. Once saved, every event is counted as it arrives.'}
      </p>
    </div>
  );
}

function MiniStat({ label, value, sub, tone, children }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'amber'; children?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
      <div className="truncate text-[11px] text-zinc-500">{label}</div>
      <div className={tone === 'amber' ? 'mt-0.5 truncate text-lg font-semibold text-amber-300 tabular-nums' : 'mt-0.5 truncate text-lg font-semibold text-zinc-50 tabular-nums'}>{value}</div>
      {sub && <div className="truncate text-[10px] text-zinc-600">{sub}</div>}
      {children}
    </div>
  );
}
