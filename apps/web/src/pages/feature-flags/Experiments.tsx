import { clsx } from 'clsx';
import { FlaskConical, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { FlagEnvironment, FlagSummary, FlagVariation } from '@shared/flags';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatCompact } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { flagsApi, FLAGS, useExperiments, useFlag, useFlagList, type ExperimentInput, type MetricInput } from './api';
import { VariationSelect } from './editors';
import { EnvName, ExperimentStatusBadge, FlagsShell, useParam, VariationChip } from './parts';

const VIEWS = ['all', 'running', 'draft', 'stopped'] as const;
type View = (typeof VIEWS)[number];

export default function Experiments() {
  useDocumentTitle('Experiments · Feature flags');
  const canEdit = useCan('responder');
  const experiments = useExperiments();
  const list = useFlagList(false);
  const [view, setView] = useParam<View>('view', 'all', VIEWS);
  const [newFor, setNewFor] = useParam<string>('new', '');
  const [createOpen, setCreateOpen] = useState(false);
  const navigate = useNavigate();
  const envs = list.data?.environments ?? [];
  const counts = useMemo(() => {
    const c: Record<View, number> = { all: 0, running: 0, draft: 0, stopped: 0 };
    for (const e of experiments.data ?? []) {
      c.all++;
      c[e.status]++;
    }
    return c;
  }, [experiments.data]);
  const shown = (experiments.data ?? []).filter((e) => view === 'all' || e.status === view);
  const open = createOpen || (canEdit && newFor !== '');
  const close = () => {
    setCreateOpen(false);
    setNewFor('');
  };
  const create = canEdit && (
    <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
      New experiment
    </Button>
  );
  return (
    <FlagsShell
      title="Experiments"
      description="A/B test flag variations against conversion and latency metrics from your spans or SDK track() events, with sample ratio checks."
      actions={create}
    >
      {open && list.data && <NewExperimentModal flags={list.data.flags} environments={envs} initialFlag={newFor} onClose={close} />}
      {experiments.isLoading ? (
        <LoadingState />
      ) : experiments.error ? (
        <ErrorState error={experiments.error} onRetry={() => void experiments.refetch()} />
      ) : !experiments.data?.length ? (
        <Card>
          <EmptyState
            icon={<FlaskConical />}
            title="No experiments yet"
            description="Split traffic between a flag's variations, then let Opsvorn tell you which one converts better, with confidence intervals and p-values."
            action={create}
          />
        </Card>
      ) : (
        <>
          <div className="mb-3">
            <SegmentedControl
              options={VIEWS.map((v) => ({ value: v, label: v === 'all' ? 'All' : v[0]!.toUpperCase() + v.slice(1), count: counts[v] }))}
              value={view}
              onChange={setView}
            />
          </div>
          <Card>
            <Table>
              <THead>
                <TH>Experiment</TH>
                <TH>Flag</TH>
                <TH>Variations</TH>
                <TH>Status</TH>
                <TH className="text-right">Units</TH>
                <TH className="text-right">Started</TH>
              </THead>
              <tbody>
                {shown.map((e) => (
                  <TR key={e.id} onClick={() => navigate(`/feature-flags/experiments/${e.id}`)}>
                    <TD className="max-w-sm">
                      <Link to={`/feature-flags/experiments/${e.id}`} className="font-medium text-zinc-100 hover:text-accent-300" onClick={(ev) => ev.stopPropagation()}>
                        {e.name}
                      </Link>
                      {e.hypothesis && <div className="mt-0.5 truncate text-xs text-zinc-500">{e.hypothesis}</div>}
                    </TD>
                    <TD>
                      <Link to={`/feature-flags/${encodeURIComponent(e.flagKey)}`} className="font-mono text-xs text-zinc-300 hover:text-accent-300" onClick={(ev) => ev.stopPropagation()}>
                        {e.flagKey}
                      </Link>
                      <div className="mt-0.5 text-xs text-zinc-500">
                        <EnvName env={envs.find((x) => x.key === e.envKey)} />
                      </div>
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      {e.variations.length} · control <span className="font-mono text-zinc-300">{e.controlVariation}</span>
                    </TD>
                    <TD>
                      <ExperimentStatusBadge status={e.status} />
                    </TD>
                    <TD className="text-right tabular text-zinc-300">{e.status === 'draft' ? <span className="text-zinc-600">—</span> : formatCompact(e.units)}</TD>
                    <TD className="text-right text-xs text-zinc-500">
                      <RelativeTime value={e.startedAt} fallback="Not started" />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
            {shown.length === 0 && <p className="px-4 py-6 text-center text-xs text-zinc-500">No {view} experiments.</p>}
          </Card>
        </>
      )}
    </FlagsShell>
  );
}

export const CONFIDENCE_OPTIONS = [
  { value: '0.9', label: '90%' },
  { value: '0.95', label: '95%' },
  { value: '0.99', label: '99%' },
];

type Preset = { label: string; hint: string; metric: MetricInput };
export const METRIC_PRESETS: Preset[] = [
  {
    label: 'Conversion event',
    hint: 'Share of users who sent a track() event',
    metric: { name: 'Checkout completed', kind: 'conversion', source: 'events', query: 'checkout_completed', unitField: '', higherIsBetter: true },
  },
  {
    label: 'Revenue per user',
    hint: 'Sum of track() values per user',
    metric: { name: 'Revenue per user', kind: 'mean', source: 'events', query: 'purchase', unitField: '', higherIsBetter: true },
  },
  {
    label: 'Users with errors',
    hint: 'Share of users with an error span',
    metric: { name: 'Users with errors', kind: 'conversion', source: 'spans', query: 'status:error', unitField: '@usr.id', higherIsBetter: false },
  },
  {
    label: 'Latency',
    hint: 'Average span duration per user',
    metric: { name: 'Request latency', kind: 'mean', source: 'spans', query: '', unitField: '@usr.id', valueField: '@duration', higherIsBetter: false },
  },
];

export function metricError(m: MetricInput): string | null {
  if (!m.name.trim()) return 'Every metric needs a name';
  if (m.source === 'events' && !m.query.trim()) return `“${m.name}” needs an event name`;
  if (m.source === 'spans' && !m.unitField.trim()) return `“${m.name}” needs the span attribute holding the user`;
  return null;
}

/** 1–10 metrics: conversions or means over spans or SDK track() events. */
export function MetricsEditor({ metrics, onChange, disabled }: { metrics: MetricInput[]; onChange: (m: MetricInput[]) => void; disabled?: boolean }) {
  const set = (i: number, patch: Partial<MetricInput>) => onChange(metrics.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  return (
    <div className="space-y-2">
      {metrics.map((m, i) => (
        <div key={m.id ?? i} className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          <div className="flex items-center gap-2">
            <Input inputSize="sm" className="flex-1" value={m.name} disabled={disabled} onChange={(e) => set(i, { name: e.target.value })} placeholder="Metric name" aria-label="Metric name" maxLength={200} />
            <SegmentedControl
              size="sm"
              options={[
                { value: 'conversion', label: 'Conversion' },
                { value: 'mean', label: 'Mean' },
              ]}
              value={m.kind}
              onChange={(kind) => !disabled && set(i, { kind })}
            />
            {!disabled && (
              <IconButton label="Remove metric" size="sm" disabled={metrics.length <= 1} onClick={() => onChange(metrics.filter((_, j) => j !== i))}>
                <Trash2 />
              </IconButton>
            )}
          </div>
          <div className="grid gap-2 sm:grid-cols-[120px_minmax(0,1fr)]">
            <Select
              inputSize="sm"
              aria-label="Source"
              value={m.source}
              disabled={disabled}
              onChange={(e) => {
                const source = e.target.value as MetricInput['source'];
                set(i, { source, unitField: source === 'spans' && !m.unitField ? '@usr.id' : m.unitField });
              }}
              options={[
                { value: 'events', label: 'track() events' },
                { value: 'spans', label: 'Spans' },
              ]}
            />
            <Input
              inputSize="sm"
              mono
              value={m.query}
              disabled={disabled}
              onChange={(e) => set(i, { query: e.target.value })}
              placeholder={m.source === 'events' ? 'Event name, e.g. checkout_completed' : 'Span search, e.g. service:checkout status:error'}
              aria-label={m.source === 'events' ? 'Event name' : 'Span search'}
              maxLength={4000}
            />
          </div>
          {m.source === 'spans' && (
            <div className="grid gap-2 sm:grid-cols-2">
              <Input inputSize="sm" mono value={m.unitField} disabled={disabled} onChange={(e) => set(i, { unitField: e.target.value })} placeholder="@usr.id" aria-label="Span attribute holding the user" />
              {m.kind === 'mean' && (
                <Input inputSize="sm" mono value={m.valueField ?? ''} disabled={disabled} onChange={(e) => set(i, { valueField: e.target.value })} placeholder="@duration" aria-label="Measured field" />
              )}
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <p className="text-[11px] text-zinc-500">
              {m.kind === 'conversion'
                ? m.source === 'events'
                  ? 'Share of exposed users who sent this event at least once.'
                  : 'Share of exposed users with at least one matching span.'
                : m.source === 'events'
                  ? 'Average per exposed user of the sum of event values (0 without events).'
                  : `Average ${m.valueField?.trim() || '@duration'} of matching spans, per user with spans.`}
            </p>
            <Toggle size="sm" checked={m.higherIsBetter} disabled={disabled} onChange={(higherIsBetter) => set(i, { higherIsBetter })} label="Higher is better" />
          </div>
        </div>
      ))}
      {!disabled && metrics.length < 10 && (
        <Menu
          align="left"
          width="w-72"
          trigger={({ toggle }) => (
            <Button size="xs" variant="ghost" icon={<Plus />} onClick={toggle}>
              Add metric
            </Button>
          )}
          items={METRIC_PRESETS.map((p) => ({ label: p.label, hint: p.hint, onClick: () => onChange([...metrics, { ...p.metric }]) }))}
        />
      )}
    </div>
  );
}

/** Variations in the test, with the control first. */
export function VariationPicker({
  variations,
  selected,
  control,
  onChange,
  onControl,
  disabled,
}: {
  variations: FlagVariation[];
  selected: string[];
  control: string;
  onChange: (v: string[]) => void;
  onControl: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-3">
      <Field label="Control" hint="The variation users get today; others are compared with it.">
        <VariationSelect
          variations={variations}
          value={control}
          disabled={disabled}
          onChange={(v) => {
            onControl(v);
            if (!selected.includes(v)) onChange([...selected, v]);
          }}
        />
      </Field>
      <Field label="Variations in the test">
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {variations.map((v) => (
            <label key={v.key} className={clsx('flex items-center gap-2', v.key === control && 'opacity-70')}>
              <Checkbox
                checked={selected.includes(v.key)}
                disabled={disabled || v.key === control}
                ariaLabel={v.key}
                onChange={(on) => onChange(on ? [...selected, v.key] : selected.filter((x) => x !== v.key))}
              />
              <VariationChip variations={variations} variation={v.key} value />
            </label>
          ))}
        </div>
      </Field>
    </div>
  );
}

function NewExperimentModal({ flags, environments, initialFlag, onClose }: { flags: FlagSummary[]; environments: FlagEnvironment[]; initialFlag: string; onClose: () => void }) {
  const navigate = useNavigate();
  const [flagKey, setFlagKey] = useState(flags.some((f) => f.key === initialFlag) ? initialFlag : '');
  const flag = useFlag(flagKey);
  const prodEnv = environments.find((e) => e.production) ?? environments[0];
  const [envKey, setEnvKey] = useState(prodEnv?.key ?? '');
  const [name, setName] = useState('');
  const [hypothesis, setHypothesis] = useState('');
  const [control, setControl] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [metrics, setMetrics] = useState<MetricInput[]>(() => [{ ...METRIC_PRESETS[0]!.metric }]);
  const [confidence, setConfidence] = useState('0.95');
  const [seeded, setSeeded] = useState('');
  const variations = flag.data?.key === flagKey ? flag.data.variations : [];
  if (flag.data && flag.data.key === flagKey && seeded !== flagKey) {
    setSeeded(flagKey);
    const off = flag.data.defaultOffVariation;
    setControl(off);
    setSelected(flag.data.variations.slice(0, 4).map((v) => v.key));
    if (!name) setName(`${flag.data.name} experiment`);
  }
  const input: ExperimentInput = { name: name.trim(), hypothesis, flagKey, envKey, controlVariation: control, variations: selected, metrics, confidence: Number(confidence) };
  const error = !flagKey
    ? 'Pick a flag'
    : !variations.length
      ? null
      : selected.length < 2
        ? 'Pick at least two variations'
        : !name.trim()
          ? 'Give the experiment a name'
          : metrics.map(metricError).find(Boolean) ?? null;
  const create = useAction(() => flagsApi.createExperiment(input), {
    invalidate: [FLAGS],
    success: (e) => `Created ${e.name}`,
    onSuccess: (e) => {
      onClose();
      navigate(`/feature-flags/experiments/${e.id}`);
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<FlaskConical />}
      title="New experiment"
      description="Experiments start as drafts. Starting one records which users saw which variation; split traffic with a percentage rollout in targeting."
      footer={
        <>
          {error && <span className="mr-auto text-xs text-zinc-500">{error}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} disabled={!!error || !variations.length} onClick={() => create.mutate()}>
            Create draft
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Flag" required>
            <Select
              value={flagKey}
              onChange={(e) => {
                setFlagKey(e.target.value);
                setSeeded('');
              }}
              placeholder="Choose a flag…"
              options={flags.map((f) => ({ value: f.key, label: `${f.name} (${f.key})` }))}
            />
          </Field>
          <Field label="Environment" required>
            <Select value={envKey} onChange={(e) => setEnvKey(e.target.value)} options={environments.map((e) => ({ value: e.key, label: e.name }))} />
          </Field>
        </FormGrid>
        <Field label="Name" required>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="One-page checkout vs classic" maxLength={200} />
        </Field>
        <Field label="Hypothesis">
          <Textarea rows={2} value={hypothesis} onChange={(e) => setHypothesis(e.target.value)} placeholder="If we … then … because …" maxLength={4000} />
        </Field>
        {flagKey && flag.isLoading && <p className="text-xs text-zinc-500">Loading variations…</p>}
        {variations.length > 0 && <VariationPicker variations={variations} selected={selected} control={control} onChange={setSelected} onControl={setControl} />}
        <Field label="Metrics" hint="The first metric is the primary one.">
          <MetricsEditor metrics={metrics} onChange={setMetrics} />
        </Field>
        <Field label="Confidence" className="w-40">
          <Select value={confidence} onChange={(e) => setConfidence(e.target.value)} options={CONFIDENCE_OPTIONS} />
        </Field>
      </div>
    </Modal>
  );
}

