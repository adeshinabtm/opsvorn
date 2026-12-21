import { clsx } from 'clsx';
import { CircleStop, Ellipsis, FlaskConical, Pencil, Play, Scale, Trash2, TriangleAlert } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { ExperimentMetric, ExperimentMetricResult, ExperimentResults, ExperimentVariantResult, FlagDetail, FlagEnvironment, FlagExperiment } from '@shared/flags';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, Select, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, IconButton, type BadgeTone } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatLatency, formatNumber, formatPct, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { flagsApi, FLAGS, useEnvironments, useExperiment, useExperimentResults, useFlag, type MetricInput } from './api';
import { CONFIDENCE_OPTIONS, metricError, MetricsEditor, VariationPicker } from './Experiments';
import { EnvName, ExperimentStatusBadge, variationColor, VariationChip } from './parts';

export default function ExperimentPage() {
  const { id = '' } = useParams();
  const experiment = useExperiment(id);
  useDocumentTitle(experiment.data ? `${experiment.data.name} · Experiments` : 'Experiment');
  if (experiment.error instanceof ApiError && experiment.error.status === 404) return <NotFound />;
  if (experiment.isLoading) return <LoadingState />;
  if (experiment.error) return <ErrorState error={experiment.error} onRetry={() => void experiment.refetch()} />;
  if (!experiment.data) return null;
  return <ExperimentView experiment={experiment.data} />;
}

function ExperimentView({ experiment: e }: { experiment: FlagExperiment }) {
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const flag = useFlag(e.flagKey);
  const envs = useEnvironments();
  const env = envs.data?.find((x) => x.key === e.envKey);
  const results = useExperimentResults(e.id, e.status !== 'draft');
  const [editOpen, setEditOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const start = useAction(() => flagsApi.startExperiment(e.id), { invalidate: [FLAGS], success: 'Experiment started' });
  const remove = useAction(() => flagsApi.deleteExperiment(e.id), {
    invalidate: [FLAGS],
    success: `Deleted ${e.name}`,
    onSuccess: () => navigate('/feature-flags/experiments'),
  });
  const confirmDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${e.name}?`,
      message: e.status === 'draft' ? 'The draft is removed.' : 'Its exposure records and results are removed. This cannot be undone.',
      confirmLabel: 'Delete experiment',
      danger: true,
    });
    if (ok) remove.mutate();
  };
  const variations = flag.data?.variations ?? [];

  return (
    <div className="pb-10">
      {editOpen && flag.data && <EditExperimentModal experiment={e} flag={flag.data} environments={envs.data ?? []} onClose={() => setEditOpen(false)} />}
      {stopOpen && <StopModal experiment={e} onClose={() => setStopOpen(false)} />}
      <PageHeader
        back={{ to: '/feature-flags/experiments', label: 'Experiments' }}
        icon={<FlaskConical />}
        title={e.name}
        description={e.hypothesis || undefined}
        meta={
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
            <ExperimentStatusBadge status={e.status} />
            <span>
              Flag{' '}
              <Link to={`/feature-flags/${encodeURIComponent(e.flagKey)}?env=${encodeURIComponent(e.envKey)}`} className="font-mono text-zinc-300 hover:text-accent-300">
                {e.flagKey}
              </Link>
            </span>
            <EnvName env={env} className="text-zinc-300" />
            <span>{formatPct(e.confidence * 100, 1)} confidence</span>
            {e.startedAt && (
              <span>
                Started <RelativeTime value={e.startedAt} />
              </span>
            )}
            {e.stoppedAt && (
              <span>
                Stopped <RelativeTime value={e.stoppedAt} />
              </span>
            )}
            {e.createdBy && <span>by {e.createdBy.name}</span>}
          </div>
        }
        actions={
          canEdit && (
            <>
              {e.status === 'draft' && (
                <Button variant="primary" icon={<Play />} loading={start.isPending} onClick={() => start.mutate()}>
                  Start experiment
                </Button>
              )}
              {e.status === 'running' && (
                <Button icon={<CircleStop />} onClick={() => setStopOpen(true)}>
                  Stop…
                </Button>
              )}
              <Menu
                trigger={({ toggle }) => (
                  <IconButton label="Experiment actions" variant="secondary" onClick={toggle}>
                    <Ellipsis />
                  </IconButton>
                )}
                items={[
                  { label: 'Edit…', icon: <Pencil />, disabled: !flag.data, onClick: () => setEditOpen(true) },
                  'divider',
                  { label: 'Delete…', icon: <Trash2 />, danger: true, onClick: () => void confirmDelete() },
                ]}
              />
            </>
          )
        }
      />

      {e.status === 'stopped' && (
        <div className="mb-4 rounded-xl border border-zinc-800 bg-zinc-900/60 px-4 py-3 text-[13px]">
          <div className="text-xs font-medium tracking-wide text-zinc-500 uppercase">Decision</div>
          <div className="mt-1 text-zinc-200">{e.decision || <span className="text-zinc-500">No decision recorded.</span>}</div>
        </div>
      )}

      {e.status === 'draft' ? (
        <DraftOverview experiment={e} flag={flag.data} env={env} />
      ) : results.isLoading ? (
        <LoadingState />
      ) : results.error ? (
        <ErrorState error={results.error} onRetry={() => void results.refetch()} />
      ) : results.data ? (
        <Results experiment={e} results={results.data} variations={variations} />
      ) : null}
    </div>
  );
}

function DraftOverview({ experiment: e, flag, env }: { experiment: FlagExperiment; flag: FlagDetail | undefined; env: FlagEnvironment | undefined }) {
  const variations = flag?.variations ?? [];
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
      <SectionCard title="Metrics" description={`Compared at ${formatPct(e.confidence * 100, 1)} confidence. The first one is primary.`} bodyClassName="p-0">
        <ul className="divide-y divide-zinc-800/70">
          {e.metrics.map((m, i) => (
            <li key={m.id} className="flex items-start gap-3 px-4 py-3">
              <Scale className="mt-0.5 size-4 shrink-0 text-zinc-500" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
                  {m.name}
                  {i === 0 && <Badge tone="accent">Primary</Badge>}
                </div>
                <div className="mt-0.5 text-xs text-zinc-500">{describeMetric(m)}</div>
              </div>
              <Badge tone="neutral">{m.higherIsBetter ? 'Higher is better' : 'Lower is better'}</Badge>
            </li>
          ))}
        </ul>
      </SectionCard>
      <SectionCard title="Before you start" bodyClassName="space-y-3 p-4 text-[13px] text-zinc-300">
        <div className="flex flex-wrap gap-1.5">
          {e.variations.map((v) => (
            <span key={v} className="inline-flex items-center gap-1">
              <VariationChip variations={variations} variation={v} />
              {v === e.controlVariation && <span className="text-[11px] text-zinc-500">control</span>}
            </span>
          ))}
        </div>
        <ol className="list-decimal space-y-1.5 pl-4 text-xs text-zinc-400">
          <li>
            Split traffic between these variations with a percentage rule in{' '}
            <Link to={`/feature-flags/${encodeURIComponent(e.flagKey)}?env=${encodeURIComponent(e.envKey)}`} className="text-accent-300 hover:underline">
              {env?.name ?? e.envKey} targeting
            </Link>
            , bucketed by the user's targeting key.
          </li>
          <li>Evaluate the flag with a targetingKey; SDKs report who saw which variation.</li>
          <li>Send conversions with client.track() or tag spans with the user, then start the experiment.</li>
        </ol>
      </SectionCard>
    </div>
  );
}

export function describeMetric(m: ExperimentMetric): string {
  const what = m.source === 'events' ? `track("${m.query}")` : m.query.trim() ? `spans matching ${m.query}` : 'all spans';
  if (m.kind === 'conversion') return `Share of users with ${what}`;
  if (m.source === 'events') return `Sum of ${what} values per user`;
  return `Average ${m.valueField?.trim() || '@duration'} of ${what}, per user (${m.unitField})`;
}

const VERDICT: Record<ExperimentVariantResult['verdict'], [BadgeTone, string]> = {
  control: ['neutral', 'Control'],
  better: ['emerald', 'Better'],
  worse: ['rose', 'Worse'],
  inconclusive: ['slate', 'Not significant'],
};

function Results({ experiment: e, results: r, variations }: { experiment: FlagExperiment; results: ExperimentResults; variations: FlagDetail['variations'] }) {
  const daily = useMemo(
    () =>
      e.variations.map((v) => ({
        key: v,
        label: v,
        color: variationColor(variations, v),
        points: r.daily.map((d) => [Date.parse(`${d.day}T00:00:00Z`), d.units[v] ?? 0] as [number, number | null]),
      })),
    [e.variations, r.daily, variations],
  );
  const metricOf = (id: string) => e.metrics.find((m) => m.id === id);
  const primary = r.metrics[0];
  const winner = primary?.variants.find((v) => v.verdict === 'better');
  const loser = primary?.variants.find((v) => v.verdict === 'worse');
  return (
    <div className="space-y-4">
      {r.srm?.mismatch && (
        <Banner tone="rose" title="Sample ratio mismatch">
          The observed split ({e.variations.map((v) => `${v} ${formatNumber(r.srm!.observed[v] ?? 0)}`).join(', ')}) differs from the configured weights (p = {formatP(r.srm.pValue)}). Results may be biased: check that targeting, prerequisites and exposure reporting treat every variation the same.
        </Banner>
      )}
      {r.mixedUnits > 0 && (
        <Banner tone="amber" title={`${pluralize(r.mixedUnits, 'user')} saw more than one variation`}>
          They are left out of the analysis. This happens when the split or the targeting key changes while the experiment runs.
        </Banner>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Users in the test" value={formatCompact(r.units)} sub={e.variations.map((v) => `${v} ${formatCompact(r.srm?.observed[v] ?? 0)}`).join(' · ')} />
        <Stat
          label="Primary metric"
          value={winner ? `${winner.variant} wins` : loser ? `${loser.variant} loses` : 'No winner yet'}
          tone={winner ? 'emerald' : loser ? 'rose' : 'neutral'}
          sub={primary?.name}
        />
        <Stat
          label="Sample ratio"
          value={r.srm ? (r.srm.mismatch ? 'Mismatch' : 'Healthy') : 'Too few users'}
          tone={r.srm ? (r.srm.mismatch ? 'rose' : 'emerald') : 'neutral'}
          sub={r.srm ? `χ² p = ${formatP(r.srm.pValue)}` : 'Checked from 20 users'}
        />
        <Stat label="Computed" value={<RelativeTime value={r.computedAt} />} sub={e.status === 'running' ? 'Refreshes every minute' : 'Final results'} />
      </div>

      {r.metrics.map((mr, i) => (
        <MetricResult key={mr.metricId} result={mr} metric={metricOf(mr.metricId)} primary={i === 0} variations={variations} confidence={e.confidence} />
      ))}

      <SectionCard title="Users entering the test" description="New users per day and variation (UTC)." bodyClassName="p-3">
        {r.daily.length ? (
          <TimeseriesChart series={daily} type="bars" stacked height={180} format={formatCompact} legend="always" />
        ) : (
          <EmptyState compact icon={<FlaskConical />} title="No exposures yet" description="Users appear here once SDKs evaluate the flag with a targetingKey in this environment." />
        )}
      </SectionCard>
    </div>
  );
}

function Banner({ tone, title, children }: { tone: 'rose' | 'amber'; title: string; children: ReactNode }) {
  return (
    <div
      className={clsx(
        'flex items-start gap-3 rounded-xl border px-4 py-3 text-[13px]',
        tone === 'rose' ? 'border-rose-500/30 bg-rose-500/[0.07] text-rose-100' : 'border-amber-500/30 bg-amber-500/[0.06] text-amber-100',
      )}
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0" />
      <div>
        <div className="font-medium">{title}</div>
        <div className="mt-0.5 text-xs opacity-85">{children}</div>
      </div>
    </div>
  );
}

export function formatP(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return '—';
  if (p < 0.001) return '< 0.001';
  return p.toFixed(3);
}

const signed = (s: string, v: number) => (v > 0 ? `+${s}` : v < 0 ? `−${s.replace(/^-/, '')}` : s);

/** Formats a metric value (and differences of it) in the metric's unit. */
function valueFormat(metric: ExperimentMetric | undefined, kind: ExperimentMetricResult['kind']) {
  if (kind === 'conversion') return { value: (v: number) => formatPct(v * 100, 2), diff: (v: number) => signed(`${Math.abs(v * 100).toFixed(2)} pp`, v) };
  const latency = metric?.source === 'spans' && (!metric.valueField?.trim() || /^@?duration$/.test(metric.valueField.trim()));
  if (latency) return { value: formatLatency, diff: (v: number) => signed(formatLatency(Math.abs(v)), v) };
  const num = (v: number) => (Math.abs(v) >= 1000 ? formatCompact(v) : v.toFixed(Math.abs(v) >= 100 ? 1 : 2));
  return { value: num, diff: (v: number) => signed(num(Math.abs(v)), v) };
}

function MetricResult({
  result: mr,
  metric,
  primary,
  variations,
  confidence,
}: {
  result: ExperimentMetricResult;
  metric: ExperimentMetric | undefined;
  primary: boolean;
  variations: FlagDetail['variations'];
  confidence: number;
}) {
  const fmt = valueFormat(metric, mr.kind);
  const scale = Math.max(1e-12, ...mr.variants.flatMap((v) => (v.ci ? [Math.abs(v.ci[0]), Math.abs(v.ci[1])] : [])));
  return (
    <SectionCard
      title={
        <span className="flex items-center gap-2">
          {mr.name}
          {primary && <Badge tone="accent">Primary</Badge>}
        </span>
      }
      description={metric ? `${describeMetric(metric)} · ${metric.higherIsBetter ? 'higher' : 'lower'} is better · ${mr.test}` : mr.test}
      bodyClassName="p-0"
    >
      <Table>
        <THead>
          <TH>Variation</TH>
          <TH className="text-right">{mr.kind === 'conversion' ? 'Users' : 'Users with data'}</TH>
          <TH className="text-right">{mr.kind === 'conversion' ? 'Conversion' : 'Mean'}</TH>
          <TH className="text-right">Lift</TH>
          <TH className="w-[30%]">{formatPct(confidence * 100, 1)} interval of the difference</TH>
          <TH className="text-right">p-value</TH>
          <TH className="text-right">Verdict</TH>
        </THead>
        <tbody>
          {mr.variants.map((v) => {
            const [tone, label] = VERDICT[v.verdict];
            return (
              <TR key={v.variant}>
                <TD>
                  <VariationChip variations={variations} variation={v.variant} />
                </TD>
                <TD className="text-right tabular text-zinc-300">{formatNumber(v.units)}</TD>
                <TD className="text-right tabular text-zinc-100">
                  {v.units ? fmt.value(v.mean) : '—'}
                  {mr.kind === 'mean' && v.units > 1 && <div className="text-[11px] text-zinc-500">± {fmt.value(v.stddev)} sd</div>}
                </TD>
                <TD className={clsx('text-right tabular font-medium', v.verdict === 'better' ? 'text-emerald-300' : v.verdict === 'worse' ? 'text-rose-300' : 'text-zinc-400')}>
                  {v.verdict === 'control' ? <span className="text-zinc-600">baseline</span> : v.lift === null ? '—' : signed(`${Math.abs(v.lift * 100).toFixed(1)}%`, v.lift)}
                </TD>
                <TD>{v.ci ? <IntervalBar ci={v.ci} scale={scale} verdict={v.verdict} label={`${fmt.diff(v.ci[0])} to ${fmt.diff(v.ci[1])}`} /> : <span className="text-xs text-zinc-600">{v.verdict === 'control' ? '' : 'Not enough data'}</span>}</TD>
                <TD className="text-right tabular text-xs text-zinc-400">{v.verdict === 'control' ? '' : formatP(v.pValue)}</TD>
                <TD className="text-right">
                  <Badge tone={tone}>{label}</Badge>
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

/** The confidence interval of the difference vs the control, on a symmetric axis around zero. */
function IntervalBar({ ci, scale, verdict, label }: { ci: [number, number]; scale: number; verdict: ExperimentVariantResult['verdict']; label: string }) {
  const pos = (v: number) => 50 + (v / scale) * 46;
  const color = verdict === 'better' ? 'bg-emerald-400' : verdict === 'worse' ? 'bg-rose-400' : 'bg-zinc-400';
  return (
    <div title={label}>
      <div className="relative h-3">
        <div className="absolute inset-y-0 left-1/2 w-px bg-zinc-600" />
        <div className={clsx('absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full', color)} style={{ left: `${pos(ci[0])}%`, width: `${Math.max(1, pos(ci[1]) - pos(ci[0]))}%` }} />
      </div>
      <div className="mt-0.5 text-center text-[11px] text-zinc-500 tabular">{label}</div>
    </div>
  );
}

function StopModal({ experiment: e, onClose }: { experiment: FlagExperiment; onClose: () => void }) {
  const [decision, setDecision] = useState('');
  const stop = useAction(() => flagsApi.stopExperiment(e.id, decision.trim() || null), { invalidate: [FLAGS], success: 'Experiment stopped', onSuccess: onClose });
  return (
    <Modal
      open
      onClose={onClose}
      icon={<CircleStop />}
      title={`Stop ${e.name}?`}
      description="Results freeze at this moment. The flag keeps serving its current targeting; roll the winner out from the flag."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={stop.isPending} onClick={() => stop.mutate()}>
            Stop experiment
          </Button>
        </>
      }
    >
      <Field label="Decision" hint="What did you learn, and what happens next?">
        <Textarea autoFocus rows={3} value={decision} onChange={(ev) => setDecision(ev.target.value)} maxLength={2000} placeholder={`Ship “${e.variations.find((v) => v !== e.controlVariation) ?? e.controlVariation}” to everyone`} />
      </Field>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {e.variations.map((v) => (
          <Button key={v} size="xs" variant="subtle" onClick={() => setDecision(v === e.controlVariation ? `Keep “${v}”; no variation beat the control.` : `Ship “${v}” to everyone.`)}>
            {v === e.controlVariation ? `Keep ${v}` : `Ship ${v}`}
          </Button>
        ))}
      </div>
    </Modal>
  );
}

function EditExperimentModal({ experiment: e, flag, environments, onClose }: { experiment: FlagExperiment; flag: FlagDetail; environments: FlagEnvironment[]; onClose: () => void }) {
  const draft = e.status === 'draft';
  const [name, setName] = useState(e.name);
  const [hypothesis, setHypothesis] = useState(e.hypothesis);
  const [envKey, setEnvKey] = useState(e.envKey);
  const [control, setControl] = useState(e.controlVariation);
  const [selected, setSelected] = useState(e.variations);
  const [metrics, setMetrics] = useState<MetricInput[]>(e.metrics);
  const [confidence, setConfidence] = useState(String(e.confidence));
  const [decision, setDecision] = useState(e.decision ?? '');
  const error = !name.trim() ? 'Give the experiment a name' : selected.length < 2 ? 'Pick at least two variations' : (metrics.map(metricError).find(Boolean) ?? null);
  const save = useAction(
    () =>
      flagsApi.updateExperiment(e.id, {
        name: name.trim(),
        hypothesis,
        metrics,
        confidence: Number(confidence),
        ...(draft ? { envKey, controlVariation: control, variations: selected } : {}),
        ...(e.status === 'stopped' ? { decision: decision.trim() || null } : {}),
      }),
    { invalidate: [FLAGS], success: 'Experiment saved', onSuccess: onClose },
  );
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Pencil />}
      title="Edit experiment"
      description={draft ? undefined : 'The environment and variations are fixed once an experiment starts.'}
      footer={
        <>
          {error && <span className="mr-auto text-xs text-zinc-500">{error}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!!error} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Name" required>
            <Input value={name} onChange={(ev) => setName(ev.target.value)} maxLength={200} />
          </Field>
          <Field label="Environment">
            <Select value={envKey} disabled={!draft} onChange={(ev) => setEnvKey(ev.target.value)} options={environments.map((x) => ({ value: x.key, label: x.name }))} />
          </Field>
        </FormGrid>
        <Field label="Hypothesis">
          <Textarea rows={2} value={hypothesis} onChange={(ev) => setHypothesis(ev.target.value)} maxLength={4000} />
        </Field>
        <VariationPicker variations={flag.variations} selected={selected} control={control} onChange={setSelected} onControl={setControl} disabled={!draft} />
        <Field label="Metrics">
          <MetricsEditor metrics={metrics} onChange={setMetrics} />
        </Field>
        <Field label="Confidence" className="w-40">
          <Select value={confidence} onChange={(ev) => setConfidence(ev.target.value)} options={CONFIDENCE_OPTIONS.some((o) => o.value === confidence) ? CONFIDENCE_OPTIONS : [...CONFIDENCE_OPTIONS, { value: confidence, label: formatPct(Number(confidence) * 100, 1) }]} />
        </Field>
        {e.status === 'stopped' && (
          <Field label="Decision">
            <Textarea rows={2} value={decision} onChange={(ev) => setDecision(ev.target.value)} maxLength={2000} />
          </Field>
        )}
      </div>
    </Modal>
  );
}

