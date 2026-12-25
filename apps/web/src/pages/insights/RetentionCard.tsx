import { Milestone, Radar } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { DEFAULT_INSIGHT_SETTINGS, type InsightSettings } from '@shared/insights';
import { SectionCard } from '../../components/data';
import { NumberInput } from '../../components/form';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { inkColor } from '../../lib/colors';
import { formatDate, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { insightsApi, useInsightSettings } from './api';

type Key = 'retentionDays' | 'eventsRetentionDays';

// Limits match PUT /insights/settings.
const ROWS: Array<{ key: Key; title: string; description: string; icon: ReactNode; color: string; max: number; fallback: number }> = [
  {
    key: 'retentionDays',
    title: 'Insights',
    description: 'Resolved and dismissed anomalies with their root cause analysis. Open insights are always kept.',
    icon: <Radar />,
    color: '#c084fc',
    max: 365,
    fallback: DEFAULT_INSIGHT_SETTINGS.retentionDays,
  },
  {
    key: 'eventsRetentionDays',
    title: 'Change events',
    description: 'Deployments, configuration changes, feature flags and annotations.',
    icon: <Milestone />,
    color: '#a78bfa',
    max: 730,
    fallback: DEFAULT_INSIGHT_SETTINGS.eventsRetentionDays,
  },
];

const DAY = 86_400_000;

/** Retention of insights and change events (data sources › Retention); saved with the insight settings. */
export function InsightsRetentionCard() {
  const settings = useInsightSettings();
  if (!settings.data) return null;
  return <RetentionRows key={`${settings.data.retentionDays}:${settings.data.eventsRetentionDays}`} saved={settings.data} />;
}

function RetentionRows({ saved }: { saved: InsightSettings }) {
  const isAdmin = useCan('admin');
  const [draft, setDraft] = useState<Record<Key, number | null>>({ retentionDays: saved.retentionDays, eventsRetentionDays: saved.eventsRetentionDays });
  const invalid = (v: number | null, max: number) => v === null || !Number.isInteger(v) || v < 1 || v > max;
  const dirty = draft.retentionDays !== saved.retentionDays || draft.eventsRetentionDays !== saved.eventsRetentionDays;
  const valid = ROWS.every((r) => !invalid(draft[r.key], r.max));
  const save = useAction(() => insightsApi.saveSettings({ retentionDays: draft.retentionDays!, eventsRetentionDays: draft.eventsRetentionDays! }), {
    invalidate: ['insights'],
    success: 'Retention saved',
  });
  return (
    <SectionCard
      title="Insights and change events"
      icon={<Radar />}
      description={
        <>
          Cleaned hourly. Detection settings live in{' '}
          <Link to="/insights/rules?tab=settings" className="text-accent-300 hover:underline">
            Insights › Settings
          </Link>
          .
        </>
      }
      bodyClassName=""
      actions={
        isAdmin ? (
          <div className="flex items-center gap-2">
            {dirty && (
              <Button size="sm" variant="secondary" onClick={() => setDraft({ retentionDays: saved.retentionDays, eventsRetentionDays: saved.eventsRetentionDays })}>
                Discard
              </Button>
            )}
            <Button size="sm" variant="primary" disabled={!dirty || !valid} loading={save.isPending} onClick={() => save.mutate()}>
              Save changes
            </Button>
          </div>
        ) : undefined
      }
    >
      <div className="divide-y divide-zinc-800/70">
        {ROWS.map((row) => {
          const value = draft[row.key];
          const bad = invalid(value, row.max);
          return (
            <div key={row.key} className="grid grid-cols-1 items-center gap-x-6 gap-y-2 px-4 py-3.5 md:grid-cols-[minmax(0,1fr)_10rem_minmax(0,15rem)]">
              <div className="flex min-w-0 items-start gap-3">
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 [&_svg]:size-3.5" style={{ color: inkColor(row.color) }}>
                  {row.icon}
                </span>
                <div className="min-w-0">
                  <label htmlFor={`retention-${row.key}`} className="text-sm font-medium text-zinc-100">
                    {row.title}
                    {value !== saved[row.key] && <span className="ml-2 text-[11px] font-normal text-amber-300">unsaved</span>}
                  </label>
                  <p className="text-xs text-zinc-500">{row.description}</p>
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <NumberInput
                  id={`retention-${row.key}`}
                  value={value}
                  onChange={(v) => setDraft((d) => ({ ...d, [row.key]: v }))}
                  min={1}
                  max={row.max}
                  step={1}
                  suffix="days"
                  disabled={!isAdmin}
                  inputSize="sm"
                />
                <span className={bad ? 'text-[11px] text-rose-400' : 'text-[11px] text-zinc-500'}>{bad ? `Between 1 and ${pluralize(row.max, 'day')}` : `1–${pluralize(row.max, 'day')} · default ${row.fallback}`}</span>
              </div>
              <div className="text-xs text-zinc-400 md:text-right">{value !== null && !bad && <div>Back to {formatDate(Date.now() - value * DAY)}</div>}</div>
            </div>
          );
        })}
      </div>
    </SectionCard>
  );
}
