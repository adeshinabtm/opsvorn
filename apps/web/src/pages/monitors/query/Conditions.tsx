// Steps 3 and 4 of a query monitor: how the evaluated series is turned into a value and compared
// with thresholds (threshold, change, anomaly, forecast or outlier detection), then how groups
// alert and what missing data means.
import { clsx } from 'clsx';
import { Bell, BellRing } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  ANOMALY_ALGORITHMS,
  ANOMALY_DIRECTIONS,
  COMPARATOR_WORDS,
  COMPARATORS,
  DETECTION_DEFAULTS,
  DETECTION_MODES,
  evaluatesWholeWindow,
  groupNoun,
  NO_DATA_ACTIONS,
  NO_DATA_LABELS,
  SEASONALITIES,
  type Comparator,
  type Detection,
  type DetectionMode,
} from '@shared/monitorquery';
import { metricChartScale, unitLabel } from '@shared/metrics';
import { RANGE_REDUCERS, REDUCERS, type RangeReducer } from '@shared/query';
import { Field, NumberInput, SegmentedControl, Select, Toggle } from '../../../components/form';
import { isPercentMode, type DraftIssue, type DraftThresholds, type QueryDraft } from './model';
import { DurationSelect, IssueList, RadioCard, Words } from './parts';

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;

export const WINDOW_PRESETS = [MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 12 * HOUR, DAY, 2 * DAY];
const COMPARE_PRESETS = [5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, DAY, 7 * DAY];
const LOOKBACK_PRESETS = [HOUR, 4 * HOUR, 12 * HOUR, DAY, 3 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];
const HORIZON_PRESETS = [HOUR, 4 * HOUR, 12 * HOUR, DAY, 3 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 90 * DAY];
export const INTERVAL_PRESETS = [30, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR];
const DELAY_PRESETS = [0, 30, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR];
const NO_DATA_PRESETS = [2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, DAY];
const DEVIATIONS = [1, 1.5, 2, 2.5, 3, 4, 5, 6];
const TOLERANCES = [0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 7, 10];
const OUTLIER_PERCENTS = [0, 5, 10, 20, 25, 50, 100];

const MODE_META: Record<DetectionMode, { label: string; description: string }> = {
  threshold: { label: 'Threshold', description: 'Alert when the value crosses a fixed threshold.' },
  change: { label: 'Change', description: 'Alert when the value moves too far from where it was some time earlier.' },
  anomaly: { label: 'Anomaly', description: 'Alert when the value leaves the band its own history predicts, with hourly, daily or weekly seasonality.' },
  forecast: { label: 'Forecast', description: 'Alert ahead of time, when the recent trend is predicted to cross the threshold.' },
  outlier: { label: 'Outlier', description: 'Alert when one group behaves differently from the others (needs a group-by).' },
};

const REDUCER_WORDS: Record<RangeReducer, string> = {
  avg: 'average',
  sum: 'sum',
  min: 'minimum',
  max: 'maximum',
  last: 'last value',
  count: 'number of points',
  overall: 'overall value',
};
const DIRECTION_WORDS = { above: 'above', below: 'below', both: 'above or below' } as const;

const unique = <T,>(list: T[]) => [...new Set(list)];
const numberOptions = (values: number[], current: number, label: (n: number) => string) =>
  unique([...values, current])
    .sort((a, b) => a - b)
    .map((n) => ({ value: String(n), label: label(n) }));

/** A compact inline select for condition sentences. */
function InlineSelect<T extends string>({
  value,
  options,
  onChange,
  label,
  className,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
  className?: string;
}) {
  return (
    <Select aria-label={label} inputSize="sm" className={clsx('w-auto min-w-24', className)} value={value} options={options} onChange={(e) => onChange(e.target.value as T)} />
  );
}

function Sentence({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-x-2 gap-y-2">{children}</div>;
}

const issueAt = (issues: DraftIssue[], ...path: (string | number)[]) => issues.find((i) => path.every((p, k) => i.path[k] === p))?.message;

export function ConditionsStep({
  draft: d,
  onChange,
  issues,
  unit,
  intervalSeconds,
  onInterval,
}: {
  draft: QueryDraft;
  onChange: (d: QueryDraft) => void;
  issues: DraftIssue[];
  unit: string | null | undefined;
  intervalSeconds: number;
  onInterval: (s: number) => void;
}) {
  const det = d.detection;
  const pct = isPercentMode(det.mode);
  const setDetection = (patch: Partial<Detection>) => onChange({ ...d, detection: { ...det, ...patch } as Detection });
  const setMode = (mode: DetectionMode) => {
    if (mode === det.mode) return;
    const empty: DraftThresholds = { critical: null, warning: null, criticalRecovery: null, warningRecovery: null };
    // Anomaly and outlier thresholds are a share of the window's points; the others are values.
    const thresholds = isPercentMode(mode) === pct ? d.thresholds : isPercentMode(mode) ? { ...empty, critical: 50 } : empty;
    const comparator: Comparator = isPercentMode(mode) && (d.comparator === '<' || d.comparator === '<=') ? '>' : d.comparator;
    onChange({ ...d, detection: { ...DETECTION_DEFAULTS[mode] }, thresholds, comparator });
  };
  const setThreshold = (key: keyof DraftThresholds, v: number | null) => onChange({ ...d, thresholds: { ...d.thresholds, [key]: v } });

  // Short unit labels only ("%", "ms", "KiB"): a long word such as "request" would run into the input's spinner.
  // Fractions are charted as percentages but compared as 0–1, so they get no "%".
  const label = unitLabel(unit);
  const fraction = label === '%' && metricChartScale(unit, 1).factor !== 1;
  const suffix = pct || (det.mode === 'change' && det.changeType === 'percent') ? '%' : label && label.length <= 5 && !fraction ? label : undefined;
  const comparators = pct ? COMPARATORS.filter((c) => c === '>' || c === '>=') : COMPARATORS;
  const what = pct ? 'the share of flagged points' : det.mode === 'forecast' ? 'the forecast' : det.mode === 'change' ? 'the change' : 'the value';
  const windowSelect = (
    <DurationSelect
      label="Evaluation window"
      value={d.window}
      presets={WINDOW_PRESETS}
      onChange={(window) => onChange({ ...d, window })}
      invalid={Boolean(issueAt(issues, 'window'))}
    />
  );
  const reducers = d.queries.every((q) => q.source === 'metrics') ? REDUCERS : RANGE_REDUCERS;
  const reducerSelect = (
    <InlineSelect<RangeReducer>
      label="Aggregation"
      value={d.aggregation}
      options={reducers.map((r) => ({ value: r, label: REDUCER_WORDS[r] }))}
      onChange={(aggregation) => onChange({ ...d, aggregation })}
    />
  );

  const thresholdIssues = issues.filter((i) => i.path[0] === 'thresholds' || i.path[0] === 'comparator');
  const otherIssues = issues.filter((i) => !thresholdIssues.includes(i));
  const field = (key: keyof DraftThresholds, label: string, hint: string, required = false) => {
    const error = issueAt(issues, 'thresholds', key);
    return (
      <Field label={label} required={required} hint={hint} error={error}>
        <NumberInput
          value={d.thresholds[key]}
          onChange={(v) => setThreshold(key, v)}
          suffix={suffix}
          placeholder={required ? 'Required' : 'Off'}
          min={pct ? 0 : undefined}
          max={pct ? 100 : undefined}
          className={clsx(error && '[&_input]:border-rose-500/60')}
        />
      </Field>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <SegmentedControl<DetectionMode>
          value={det.mode}
          onChange={setMode}
          options={DETECTION_MODES.map((m) => ({ value: m, label: MODE_META[m].label }))}
          className="self-start"
        />
        <p className="text-xs text-zinc-500">{MODE_META[det.mode].description}</p>
      </div>

      <div className="flex flex-col gap-3 rounded-lg border border-zinc-800/70 bg-zinc-950/30 p-3" data-testid="condition-sentence">
        {det.mode === 'threshold' && (
          <Sentence>
            <Words>Evaluate the</Words>
            {reducerSelect}
            <Words>of the query over the last</Words>
            {windowSelect}
          </Sentence>
        )}
        {det.mode === 'change' && (
          <Sentence>
            <Words>Evaluate the</Words>
            <InlineSelect
              label="Change type"
              value={det.changeType}
              options={[
                { value: 'percent', label: '% change' },
                { value: 'absolute', label: 'change' },
              ]}
              onChange={(changeType) => setDetection({ changeType })}
            />
            <Words>in the</Words>
            {reducerSelect}
            <Words>over the last</Words>
            {windowSelect}
            <Words>compared with</Words>
            <DurationSelect label="Compare with" value={det.compareToSeconds} presets={COMPARE_PRESETS} onChange={(compareToSeconds) => setDetection({ compareToSeconds })} />
            <Words>earlier</Words>
          </Sentence>
        )}
        {det.mode === 'anomaly' && (
          <>
            <Sentence>
              <Words>Count the points over the last</Words>
              {windowSelect}
              <Words>that are</Words>
              <InlineSelect
                label="Direction"
                value={det.direction}
                options={ANOMALY_DIRECTIONS.map((v) => ({ value: v, label: DIRECTION_WORDS[v] }))}
                onChange={(direction) => setDetection({ direction })}
              />
              <Words>the expected band</Words>
            </Sentence>
            <Sentence>
              <Words>Band:</Words>
              <InlineSelect
                label="Algorithm"
                value={det.algorithm}
                options={ANOMALY_ALGORITHMS.map((v) => ({ value: v, label: v }))}
                onChange={(algorithm) => setDetection({ algorithm })}
              />
              <Words>algorithm,</Words>
              <Select
                aria-label="Deviations"
                inputSize="sm"
                className="w-auto min-w-16"
                value={String(det.deviations)}
                options={numberOptions(DEVIATIONS, det.deviations, String)}
                onChange={(e) => setDetection({ deviations: Number(e.target.value) })}
              />
              <Words>deviations wide,</Words>
              <InlineSelect
                label="Seasonality"
                value={det.seasonality}
                options={SEASONALITIES.map((v) => ({ value: v, label: v }))}
                onChange={(seasonality) => setDetection({ seasonality })}
              />
              <Words>seasonality</Words>
            </Sentence>
            <p className="text-[11px] text-zinc-500">
              <span className="text-zinc-400">basic</span> follows recent values without seasonality, <span className="text-zinc-400">agile</span> adapts quickly to level shifts,
              and <span className="text-zinc-400">robust</span> keeps a stable seasonal baseline that ignores short spikes.
            </p>
          </>
        )}
        {det.mode === 'forecast' && (
          <Sentence>
            <Words>Forecast the value</Words>
            <DurationSelect label="Forecast horizon" value={det.horizonSeconds} presets={HORIZON_PRESETS} onChange={(horizonSeconds) => setDetection({ horizonSeconds })} />
            <Words>ahead from the trend over the last</Words>
            <DurationSelect label="Forecast lookback" value={det.lookbackSeconds} presets={LOOKBACK_PRESETS} onChange={(lookbackSeconds) => setDetection({ lookbackSeconds })} />
          </Sentence>
        )}
        {det.mode === 'outlier' && (
          <Sentence>
            <Words>Count the points over the last</Words>
            {windowSelect}
            <Words>where a group is more than</Words>
            <Select
              aria-label="Tolerance"
              inputSize="sm"
              className="w-auto min-w-16"
              value={String(det.tolerance)}
              options={numberOptions(TOLERANCES, det.tolerance, String)}
              onChange={(e) => setDetection({ tolerance: Number(e.target.value) })}
            />
            <Words>deviations and at least</Words>
            <Select
              aria-label="Minimum difference"
              inputSize="sm"
              className="w-auto min-w-16"
              value={String(det.percent)}
              options={numberOptions(OUTLIER_PERCENTS, det.percent, (n) => `${n}%`)}
              onChange={(e) => setDetection({ percent: Number(e.target.value) })}
            />
            <Words>away from the median of all groups</Words>
          </Sentence>
        )}
        <Sentence>
          <Words>Alert when {what} is</Words>
          <InlineSelect<Comparator>
            label="Comparator"
            value={d.comparator}
            options={comparators.map((c) => ({ value: c, label: `${COMPARATOR_WORDS[c]} (${c})` }))}
            onChange={(comparator) => onChange({ ...d, comparator })}
            className="min-w-36"
          />
          <Words>a threshold</Words>
        </Sentence>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="thresholds">
        {field('critical', 'Alert threshold', pct ? 'Share of points flagged' : 'Opens an alert', true)}
        {field('warning', 'Warning threshold', 'Optional early warning')}
        {field('criticalRecovery', 'Alert recovery', 'Resolve only past this')}
        {field('warningRecovery', 'Warning recovery', 'Clear the warning past this')}
      </div>
      <IssueList issues={thresholdIssues.filter((i) => !['critical', 'warning', 'criticalRecovery', 'warningRecovery'].includes(String(i.path[1])))} />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Evaluate every" hint="How often the monitor runs its query">
          <DurationSelect label="Evaluate every" value={intervalSeconds} presets={INTERVAL_PRESETS} onChange={onInterval} className="w-full" />
        </Field>
        <Field label="Delay evaluation by" hint="Wait for late data: evaluate a window ending this long ago" error={issueAt(issues, 'evaluationDelaySeconds')}>
          <DurationSelect
            label="Delay evaluation by"
            value={d.evaluationDelaySeconds}
            presets={DELAY_PRESETS}
            onChange={(evaluationDelaySeconds) => onChange({ ...d, evaluationDelaySeconds })}
            className="w-full"
            zero="No delay"
          />
        </Field>
      </div>
      {d.thresholds.warning !== null && (
        <Toggle
          checked={d.notifyOnWarn}
          onChange={(notifyOnWarn) => onChange({ ...d, notifyOnWarn })}
          label="Notify on warning"
          description="Warnings also open an alert (with warning severity) and page; otherwise they only show on the monitor."
        />
      )}
      <IssueList issues={otherIssues} />
    </div>
  );
}

export function GroupingStep({
  draft: d,
  onChange,
  issues,
  groupBy,
  groupCount,
}: {
  draft: QueryDraft;
  onChange: (d: QueryDraft) => void;
  issues: DraftIssue[];
  groupBy: string[];
  groupCount: number | null;
}) {
  const grouped = groupBy.length > 0;
  const many = groupNoun(groupBy, 2);
  const one = groupNoun(groupBy, 1);
  const setMulti = (multiAlert: boolean) => onChange({ ...d, multiAlert, __alertTouched: true });
  const noData = d.noData;
  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2" role="radiogroup" aria-label="Alert grouping">
        <RadioCard
          checked={!d.multiAlert}
          onSelect={() => setMulti(false)}
          icon={<Bell />}
          title="Simple alert"
          testId="simple-alert"
          description={grouped ? `One alert for the whole monitor, open while any ${one} triggers.` : 'One alert for the monitor.'}
        />
        <RadioCard
          checked={d.multiAlert}
          disabled={!grouped}
          onSelect={() => setMulti(true)}
          icon={<BellRing />}
          title={grouped ? `Multi alert: one per ${one}` : 'Multi alert'}
          testId="multi-alert"
          description={
            grouped
              ? `Each ${one} alerts and recovers on its own${groupCount !== null ? ` (${groupCount} ${groupCount === 1 ? one : many} right now)` : ''}.`
              : 'Group the query (for example by host) to alert separately for each group.'
          }
        />
      </div>
      <div className="flex flex-col gap-3">
        <Sentence>
          <Words>When {grouped ? `a ${one}` : 'the query'} has no data for</Words>
          <DurationSelect
            label="No data after"
            value={noData.afterSeconds}
            presets={NO_DATA_PRESETS}
            onChange={(afterSeconds) => onChange({ ...d, noData: { ...noData, afterSeconds } })}
          />
          <Select
            aria-label="When data is missing"
            inputSize="sm"
            className="w-auto min-w-44"
            value={noData.action}
            options={NO_DATA_ACTIONS.map((a) => ({ value: a, label: NO_DATA_LABELS[a] }))}
            onChange={(e) => onChange({ ...d, noData: { ...noData, action: e.target.value as QueryDraft['noData']['action'] } })}
          />
        </Sentence>
        {!evaluatesWholeWindow(d) && (
          <Toggle
            checked={d.requireFullWindow}
            onChange={(requireFullWindow) => onChange({ ...d, requireFullWindow })}
            label="Require a full window of data"
            description={`Skip ${grouped ? many : 'evaluations'} whose data starts after the window begins, e.g. new hosts or sparse metrics.`}
          />
        )}
      </div>
      <IssueList issues={issues} />
    </div>
  );
}
