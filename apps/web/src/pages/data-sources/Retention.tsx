import type { RetentionResponse, UsageResponse } from '@shared/intake';
import type { TelemetryRetention, TelemetrySignal } from '@shared/telemetry';
import { Archive, Info, RotateCcw, Sparkles } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { ErrorState, LoadingState, SectionCard } from '../../components/data';
import { NumberInput } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { inkColor } from '../../lib/colors';
import { formatCompact, formatDate, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { InsightsRetentionCard } from '../insights/RetentionCard';
import { intakeApi, useTelemetryRetention, useTelemetryUsage } from './api';
import { SIGNAL_META } from './parts';

type Key = keyof TelemetryRetention;

interface Row {
  key: Key;
  signal: TelemetrySignal;
  title: string;
  description: string;
  estimate: boolean;
  /** Overrides the signal's icon and color. */
  icon?: ReactNode;
  color?: string;
  note?: string;
}

const ROWS: Row[] = [
  { key: 'metricsRawDays', signal: 'metrics', title: 'Metric points', description: 'Full-resolution points behind recent, zoomed-in metric queries.', estimate: true },
  { key: 'metricsRollupDays', signal: 'metrics', title: 'Metric rollups', description: 'Downsampled rollups that power long time ranges and trends.', estimate: false },
  { key: 'logsDays', signal: 'logs', title: 'Logs', description: 'Log events with their attributes, tags and trace links.', estimate: true },
  { key: 'spansDays', signal: 'spans', title: 'Traces', description: 'Spans with their events, links and resource attributes.', estimate: true },
  { key: 'profilesDays', signal: 'profiles', title: 'Profiles', description: 'Continuous profiler uploads and their hourly rollups.', estimate: true },
  {
    key: 'llmDays',
    signal: 'spans',
    title: 'LLM interactions',
    description: 'Prompts, completions, checks and evaluations captured from LLM spans.',
    estimate: false,
    icon: <Sparkles />,
    color: '#c084fc',
    note: 'Kept apart from traces; the underlying spans follow trace retention',
  },
];

const DAY = 86_400_000;

export default function Retention() {
  useDocumentTitle('Retention · Data sources');
  const retention = useTelemetryRetention();
  if (retention.isLoading)
    return (
      <Card>
        <LoadingState label="Loading retention…" />
      </Card>
    );
  if (retention.error || !retention.data)
    return (
      <Card>
        <ErrorState error={retention.error} onRetry={() => void retention.refetch()} />
      </Card>
    );
  // Remount the form when the saved settings change so the draft starts from them.
  return (
    <div className="flex flex-col gap-4">
      <RetentionForm key={JSON.stringify(retention.data.retention)} data={retention.data} />
      <InsightsRetentionCard />
    </div>
  );
}

/** Records per day for each signal over the last week, measured from the first hour that had data. */
function useIngestRates(): Partial<Record<TelemetrySignal, number>> {
  const [now] = useState(() => Date.now());
  const usage = useTelemetryUsage(now - 7 * DAY, now);
  return useMemo(() => (usage.data ? ratesFrom(usage.data) : {}), [usage.data]);
}

function ratesFrom(data: UsageResponse): Partial<Record<TelemetrySignal, number>> {
  const out: Partial<Record<TelemetrySignal, number>> = {};
  for (const s of data.bySignal) {
    const first = s.points.find((p) => p.count > 0);
    if (!first) continue;
    const window = Math.max(data.to - first.t, 3_600_000);
    out[s.key] = (s.count / window) * DAY;
  }
  return out;
}

function RetentionForm({ data }: { data: RetentionResponse }) {
  const isAdmin = useCan('admin');
  const [draft, setDraft] = useState<Record<Key, number | null>>(data.retention);
  const rates = useIngestRates();
  const errors = Object.fromEntries(
    ROWS.map(({ key }) => {
      const v = draft[key];
      const [min, max] = data.limits[key];
      return [key, v === null || !Number.isInteger(v) || v < min || v > max ? `Between ${min} and ${max} days` : undefined];
    }),
  ) as Record<Key, string | undefined>;
  const changed = ROWS.filter(({ key }) => draft[key] !== data.retention[key]).map((r) => r.key);
  const valid = ROWS.every(({ key }) => !errors[key]);
  const isDefault = ROWS.every(({ key }) => draft[key] === data.defaults[key]);
  const save = useAction(() => intakeApi.saveRetention(Object.fromEntries(changed.map((k) => [k, draft[k]])) as Partial<TelemetryRetention>), {
    invalidate: ['telemetry-retention'],
    success: 'Retention saved',
  });
  const rollupShorter = (draft.metricsRollupDays ?? 0) < (draft.metricsRawDays ?? 0);

  return (
    <SectionCard
      title="Retention"
      icon={<Archive />}
      description="How long Opsvorn keeps telemetry. Older data is deleted automatically in the background."
      bodyClassName=""
      actions={
        isAdmin ? (
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" icon={<RotateCcw />} disabled={isDefault} onClick={() => setDraft(data.defaults)}>
              Reset to defaults
            </Button>
            {changed.length > 0 && (
              <Button size="sm" variant="secondary" onClick={() => setDraft(data.retention)}>
                Discard
              </Button>
            )}
            <Button size="sm" variant="primary" disabled={!changed.length || !valid} loading={save.isPending} onClick={() => save.mutate()}>
              Save changes
            </Button>
          </div>
        ) : undefined
      }
    >
      <div className="divide-y divide-zinc-800/70">
        {ROWS.map((row) => {
          const meta = SIGNAL_META[row.signal];
          const [min, max] = data.limits[row.key];
          const value = draft[row.key];
          const rate = rates[row.signal];
          const dirty = value !== data.retention[row.key];
          return (
            <div key={row.key} className="grid grid-cols-1 items-center gap-x-6 gap-y-2 px-4 py-3.5 md:grid-cols-[minmax(0,1fr)_10rem_minmax(0,15rem)]">
              <div className="flex min-w-0 items-start gap-3">
                <span
                  className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 [&_svg]:size-3.5"
                  style={{ color: inkColor(row.color ?? meta.color) }}
                >
                  {row.icon ?? meta.icon}
                </span>
                <div className="min-w-0">
                  <label htmlFor={`retention-${row.key}`} className="text-sm font-medium text-zinc-100">
                    {row.title}
                    {dirty && <span className="ml-2 text-[11px] font-normal text-amber-300">unsaved</span>}
                  </label>
                  <p className="text-xs text-zinc-500">{row.description}</p>
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <NumberInput
                  id={`retention-${row.key}`}
                  value={value}
                  onChange={(v) => setDraft((d) => ({ ...d, [row.key]: v }))}
                  min={min}
                  max={max}
                  step={1}
                  suffix="days"
                  disabled={!isAdmin}
                  inputSize="sm"
                />
                <span className={errors[row.key] ? 'text-[11px] text-rose-400' : 'text-[11px] text-zinc-500'}>
                  {errors[row.key] ?? `${min}–${max} days · default ${data.defaults[row.key]}`}
                </span>
              </div>
              <div className="text-xs text-zinc-400 md:text-right">
                {value !== null && !errors[row.key] && <div>Back to {formatDate(Date.now() - value * DAY)}</div>}
                {row.estimate ? (
                  rate ? (
                    <div className="text-zinc-500">
                      ≈ {formatCompact(rate)}/day{value !== null && !errors[row.key] ? ` · ≈ ${formatCompact(rate * value)} ${meta.unit} kept` : ''}
                    </div>
                  ) : (
                    <div className="text-zinc-600">No recent {meta.label.toLowerCase()} ingested</div>
                  )
                ) : row.note ? (
                  <div className="text-zinc-500">{row.note}</div>
                ) : (
                  <div className="text-zinc-500">Used for charts beyond {draft.metricsRawDays ?? '–'} days</div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {(rollupShorter || !isAdmin) && (
        <div className="flex flex-col gap-1.5 border-t border-zinc-800/70 px-4 py-3 text-xs">
          {rollupShorter && (
            <p className="flex items-center gap-2 text-amber-300">
              <Info className="size-3.5 shrink-0" />
              Metric rollups expire before raw points, so long-range metric charts will be empty beyond {pluralize(draft.metricsRollupDays ?? 0, 'day')}.
            </p>
          )}
          {!isAdmin && (
            <p className="flex items-center gap-2 text-zinc-500">
              <Info className="size-3.5 shrink-0" />
              Only admins can change retention.
            </p>
          )}
        </div>
      )}
    </SectionCard>
  );
}
