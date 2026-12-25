import { Crosshair, Gauge, Play, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  applyOverrides,
  breakpointErrors,
  breakpointSteps,
  configErrors,
  DEFAULT_BREAKPOINT,
  EXECUTOR_META,
  formatDuration,
  MAX_SCRIPT_VUS,
  parseDuration,
  planTotals,
  type BreakpointOptions,
  type LoadTest,
  type RunOverrides,
} from '@shared/loadtest';
import { ErrorState, LoadingState } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, MultiSelect, NumberInput, SegmentedControl } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useHosted } from '../../lib/auth';
import { useAction, useLocations } from '../../lib/hooks';
import { loadApi, paths, useLoadSettings, useLoadTest, type StartRunInput } from './api';
import { ProfileChart, XYChart } from './charts';
import { fmtCount, fmtRps, fmtSec } from './util';

type Mode = 'test' | 'breakpoint';

/** Starts a run with optional overrides, or a breaking-point search. */
export function RunDialog({ testId, open, onClose, initialMode = 'test' }: { testId: string; open: boolean; onClose: () => void; initialMode?: Mode }) {
  const test = useLoadTest(testId);
  return (
    <Modal open={open} onClose={onClose} size="lg" icon={<Play />} title={test.data ? `Run ${test.data.name}` : 'Run load test'}>
      {test.isLoading ? <LoadingState /> : test.error ? <ErrorState error={test.error} /> : <RunForm test={test.data!} onClose={onClose} initialMode={initialMode} />}
    </Modal>
  );
}

function RunForm({ test, onClose, initialMode }: { test: LoadTest; onClose: () => void; initialMode: Mode }) {
  const navigate = useNavigate();
  const settings = useLoadSettings();
  const locations = useLocations();
  const [mode, setMode] = useState<Mode>(initialMode);
  const [vus, setVus] = useState<number | null>(null);
  const [rate, setRate] = useState<number | null>(null);
  const [duration, setDuration] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [variables, setVariables] = useState<Record<string, string>>({});
  const [locs, setLocs] = useState<string[]>(test.locations);
  const [version, setVersion] = useState('');
  const [commit, setCommit] = useState('');
  const [note, setNote] = useState('');
  const [bp, setBp] = useState<BreakpointOptions>(DEFAULT_BREAKPOINT);

  const base = planTotals(test.config.scenarios);
  const hasOpen = test.config.scenarios.some((s) => EXECUTOR_META[s.executor.type].model === 'open');
  const hasClosed = test.config.scenarios.some((s) => EXECUTOR_META[s.executor.type].model !== 'open');
  const durSec = duration.trim() ? parseDuration(duration) : null;
  const overrides: RunOverrides = {
    ...(vus ? { vus } : {}),
    ...(rate ? { rate } : {}),
    ...(durSec && Number.isFinite(durSec) ? { duration: durSec } : {}),
    ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
    ...(Object.keys(variables).length ? { variables } : {}),
    ...(locs.length ? { locations: locs } : {}),
    ...(version.trim() ? { version: version.trim() } : {}),
    ...(commit.trim() ? { commit: commit.trim() } : {}),
    ...(note.trim() ? { note: note.trim() } : {}),
  };
  const effective = useMemo(() => applyOverrides(test.config, overrides), [JSON.stringify(overrides), test.config]); // eslint-disable-line react-hooks/exhaustive-deps
  const totals = planTotals(effective.scenarios);
  const limits = settings.data?.settings;
  const problems: string[] = [];
  if (duration.trim() && !(durSec && Number.isFinite(durSec))) problems.push('Use a duration like 90s, 5m or 1h30m');
  if (mode === 'test') {
    problems.push(...configErrors(effective));
    if (limits && totals.vus > limits.maxVus) problems.push(`${fmtCount(totals.vus)} VUs is above the limit of ${fmtCount(limits.maxVus)} per run`);
    if (limits && totals.rps !== null && totals.rps > limits.maxRps) problems.push(`About ${fmtRps(totals.rps)} is above the limit of ${fmtRps(limits.maxRps)}`);
    if (limits && totals.durationSec > limits.maxDurationSec) problems.push(`${fmtSec(totals.durationSec)} of load is longer than the limit of ${fmtSec(limits.maxDurationSec)}`);
  } else {
    problems.push(...breakpointErrors(bp));
    if (limits && bp.maxRate > limits.maxRps) problems.push(`A top rate of ${fmtRps(bp.maxRate)} is above the limit of ${fmtRps(limits.maxRps)}`);
  }
  const script = test.kind === 'script';
  if (script && mode === 'breakpoint' && bp.maxVUs && bp.maxVUs > MAX_SCRIPT_VUS) problems.push(`Script tests run at most ${MAX_SCRIPT_VUS} VUs per location`);
  const onServer = !locs.length || locs.some((id) => locations.data?.find((l) => l.id === id)?.local);
  const hosted = useHosted();
  const scriptsBlocked = script && onServer && limits !== undefined && !limits.allowScriptsOnServer;
  const steps = mode === 'breakpoint' && !breakpointErrors(bp).length ? breakpointSteps(bp) : [];
  const bpDuration = steps.length ? steps[steps.length - 1]!.to : 0;

  const start = useAction((body: StartRunInput) => loadApi.start(test.id, body), {
    invalidate: [['load-test', test.id], 'load-tests', 'load-test-runs'],
    onSuccess: (run) => {
      onClose();
      navigate(paths.run(run.id));
    },
  });

  const submit = () =>
    start.mutate(
      mode === 'breakpoint'
        ? { mode, breakpoint: bp, ...pick(overrides, ['baseUrl', 'variables', 'locations', 'version', 'commit', 'note']) }
        : { mode: 'test', ...overrides },
    );

  return (
    <div className="flex flex-col gap-4">
      <SegmentedControl<Mode>
        value={mode}
        onChange={setMode}
        options={[
          { value: 'test', label: 'Load test', icon: <Gauge /> },
          { value: 'breakpoint', label: 'Find the breaking point', icon: <Crosshair /> },
        ]}
      />
      {mode === 'test' ? (
        <>
          <FormGrid cols={3}>
            {hasClosed && (
              <Field label="Virtual users" hint={`Plan: ${fmtCount(base.vus)}. Scales every stage.`}>
                <NumberInput value={vus} onChange={setVus} min={1} placeholder={String(base.vus)} suffix="VUs" />
              </Field>
            )}
            {hasOpen && (
              <Field label="Peak arrival rate" hint="Iterations per second across open-model scenarios.">
                <NumberInput value={rate} onChange={setRate} min={0.1} step={1} placeholder="as planned" suffix="/s" />
              </Field>
            )}
            <Field label="Duration" hint={`Plan: ${formatDuration(base.durationSec)}. Keeps the shape.`}>
              <Input value={duration} onChange={(e) => setDuration(e.target.value)} placeholder={formatDuration(base.durationSec)} mono />
            </Field>
          </FormGrid>
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
            <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-400">
              <span>
                Up to <span className="tabular text-zinc-100">{fmtCount(totals.vus)}</span> VUs
              </span>
              {totals.rps !== null && (
                <span>
                  ~<span className="tabular text-zinc-100">{fmtRps(totals.rps)}</span> requests at peak
                </span>
              )}
              <span>
                <span className="tabular text-zinc-100">{formatDuration(totals.durationSec)}</span> of load
              </span>
              {locs.length > 1 && <span>split across {locs.length} locations</span>}
            </div>
            <ProfileChart scenarios={effective.scenarios} height={130} />
          </div>
        </>
      ) : (
        <>
          <p className="text-xs leading-relaxed text-zinc-500">
            Steps up the arrival rate and holds each step until a threshold breaks (or an error spike aborts the run). The result is the highest rate at which every latency and
            error threshold held, your service's capacity for this flow.
          </p>
          <FormGrid cols={3}>
            <Field label="Start at">
              <NumberInput value={bp.startRate} onChange={(v) => setBp({ ...bp, startRate: v ?? 0 })} min={0.1} suffix="/s" />
            </Field>
            <Field label="Step up by">
              <NumberInput value={bp.stepRate} onChange={(v) => setBp({ ...bp, stepRate: v ?? 0 })} min={0.1} suffix="/s" />
            </Field>
            <Field label="Up to">
              <NumberInput value={bp.maxRate} onChange={(v) => setBp({ ...bp, maxRate: v ?? 0 })} min={0.1} suffix="/s" />
            </Field>
            <Field label="Hold each step">
              <NumberInput value={bp.stepDuration} onChange={(v) => setBp({ ...bp, stepDuration: v ?? 0 })} min={5} suffix="s" />
            </Field>
            <Field label="Ramp between steps">
              <NumberInput value={bp.rampDuration ?? 5} onChange={(v) => setBp({ ...bp, rampDuration: v ?? 5 })} min={1} suffix="s" />
            </Field>
            <Field label="Max VUs" hint={script ? `Default: enough for 2 s iterations, at most ${MAX_SCRIPT_VUS}.` : 'Default: enough for 2 s iterations.'}>
              <NumberInput value={bp.maxVUs ?? null} onChange={(v) => setBp({ ...bp, maxVUs: v ?? undefined })} min={1} placeholder="auto" />
            </Field>
          </FormGrid>
          {steps.length > 0 && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
              <div className="mb-2 text-xs text-zinc-400">
                <span className="tabular text-zinc-100">{steps.length}</span> steps from {fmtRps(steps[0]!.target)} to {fmtRps(steps[steps.length - 1]!.target)} over at most{' '}
                <span className="tabular text-zinc-100">{formatDuration(bpDuration)}</span>; stops at the first step that breaks a threshold.
              </div>
              <XYChart
                height={110}
                xDomain={[0, bpDuration]}
                yFormat={(v) => `${v}/s`}
                legend="none"
                series={[
                  {
                    key: 'rate',
                    label: 'Iterations/s',
                    color: '#fbbf24',
                    type: 'area',
                    points: [[0, 0] as [number, number], ...steps.flatMap((s): Array<[number, number]> => [[s.from, s.target], [s.to, s.target]])],
                  },
                ]}
              />
            </div>
          )}
        </>
      )}

      <details className="group rounded-lg border border-zinc-800 bg-zinc-950/30 px-3 py-2 [&_summary::-webkit-details-marker]:hidden">
        <summary className="cursor-pointer text-xs font-medium text-zinc-400 select-none group-open:mb-3 hover:text-zinc-200">Target, locations and release</summary>
        <div className="flex flex-col gap-3">
          <FormGrid cols={2}>
            <Field label="Base URL" hint="Point the same flow at another environment.">
              <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={test.config.baseUrl || 'https://staging.example.com'} mono />
            </Field>
            <Field label="Locations" hint="The load is split between them.">
              <MultiSelect
                value={locs}
                onChange={setLocs}
                placeholder="This server"
                options={(locations.data ?? []).map((l) => ({ value: l.id, label: l.name, hint: `${l.region}${l.online || l.local ? '' : ' · offline'}` }))}
              />
            </Field>
            <Field label="Version" hint="Shown on the trend chart and in comparisons.">
              <Input value={version} onChange={(e) => setVersion(e.target.value)} placeholder="v2.14.0" mono />
            </Field>
            <Field label="Commit">
              <Input value={commit} onChange={(e) => setCommit(e.target.value)} placeholder="9f3c2a1" mono />
            </Field>
          </FormGrid>
          <Field label="Note">
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="After the connection-pool change" />
          </Field>
          <Field label="Variables" hint="Merged over the test's variables for this run.">
            <KeyValueEditor value={variables} onChange={setVariables} keyPlaceholder="name" valuePlaceholder="value" addLabel="Add variable" />
          </Field>
        </div>
      </details>

      {scriptsBlocked && (
        <div className="flex gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] p-3 text-xs text-amber-200">
          <TriangleAlert className="mt-px size-3.5 shrink-0 text-amber-400" />
          <span>
            {hosted ? (
              'k6 scripts run in your own network.'
            ) : (
              <>
                k6 scripts run JavaScript, so this server runs them only if an owner allows it under{' '}
                <Link to="/load-tests?tab=settings" className="underline underline-offset-2" onClick={onClose}>
                  Settings
                </Link>
                .
              </>
            )}{' '}
            Pick a private location under “Target, locations and release”.
          </span>
        </div>
      )}
      {problems.length > 0 && (
        <div className="flex flex-col gap-1 rounded-lg border border-rose-500/20 bg-rose-500/5 p-3 text-xs text-rose-200">
          {problems.slice(0, 6).map((p) => (
            <div key={p} className="flex gap-2">
              <TriangleAlert className="mt-px size-3.5 shrink-0 text-rose-400" />
              {p}
            </div>
          ))}
        </div>
      )}
      <div className="-mx-5 -mb-4 flex justify-end gap-2 rounded-b-xl border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" icon={mode === 'breakpoint' ? <Crosshair /> : <Play />} onClick={submit} loading={start.isPending} disabled={problems.length > 0 || scriptsBlocked}>
          {mode === 'breakpoint' ? 'Find breaking point' : 'Start run'}
        </Button>
      </div>
    </div>
  );
}

function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
