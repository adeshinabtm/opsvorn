import { Bug, CircleStop, ExternalLink, Play, RotateCcw } from 'lucide-react';
import { Link } from 'react-router';
import { stepTitle, type RpaDefinition } from '@shared/rpa';
import { CopyButton } from '../../../components/data';
import { Badge, Button, Spinner } from '../../../components/ui';
import { formatMs } from '../../../lib/format';
import { useAction } from '../../../lib/hooks';
import { ACTIVE_STATUSES, rpaApi, useRpaRun } from '../api';
import { KeyValues, RunStatusBadge } from '../parts';
import { StepTimeline } from '../Timeline';
import { getStep } from './tree';

/** The latest debug run of the draft: live timeline, screenshots of every step, logs and outputs. */
export function DebugPanel({
  runId,
  definition,
  selectedId,
  onSelectStep,
  onStart,
  starting,
}: {
  runId: string | null;
  definition: RpaDefinition;
  selectedId: string | null;
  onSelectStep: (id: string) => void;
  onStart: () => void;
  starting: boolean;
}) {
  const run = useRpaRun(runId ?? undefined);
  const cancel = useAction(() => rpaApi.cancelRun(runId!), { invalidate: [['rpa', 'run', runId ?? '']], success: 'Debug run cancelled' });

  if (!runId) {
    return (
      <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
        <span className="flex size-10 items-center justify-center rounded-full bg-sky-500/10 text-sky-300 ring-1 ring-sky-500/25">
          <Bug className="size-5" />
        </span>
        <div>
          <p className="text-sm font-medium text-zinc-100">Try the draft without publishing</p>
          <p className="mt-1 text-xs leading-relaxed text-zinc-400">
            A debug run executes the unsaved draft at high priority, screenshots every browser step and never pages anyone. Use “Run to here” on a step to stop after it.
          </p>
        </div>
        <Button size="sm" variant="primary" icon={<Play className="size-3.5" />} loading={starting} onClick={onStart}>
          Start a debug run
        </Button>
      </div>
    );
  }
  if (!run.data) return <div className="flex justify-center py-10">{run.isError ? <p className="text-sm text-rose-300">Could not load the debug run.</p> : <Spinner />}</div>;

  const r = run.data;
  const active = ACTIVE_STATUSES.includes(r.status);
  const until = r.debugUntil ? getStep(definition.steps, r.debugUntil) : null;
  const elapsed = r.durationMs ?? (r.startedAt ? Date.now() - Date.parse(r.startedAt) : null);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <RunStatusBadge status={r.status} />
        <span className="text-sm font-medium text-zinc-100">Debug run #{r.number}</span>
        {elapsed !== null && <span className="tabular text-xs text-zinc-500">{formatMs(elapsed)}</span>}
        <div className="ml-auto flex items-center gap-1">
          {active ? (
            <Button size="xs" variant="ghost" icon={<CircleStop className="size-3.5" />} loading={cancel.isPending} onClick={() => cancel.mutate()}>
              Stop
            </Button>
          ) : (
            <Button size="xs" variant="ghost" icon={<RotateCcw className="size-3.5" />} loading={starting} onClick={onStart}>
              Run again
            </Button>
          )}
          <Link to={`/rpa/runs/${r.id}`} className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs text-zinc-400 hover:text-zinc-100">
            <ExternalLink className="size-3.5" />
            Open
          </Link>
        </div>
      </div>
      {until && <p className="text-xs text-zinc-400">Stops after “{stepTitle(until)}”.</p>}
      {r.status === 'queued' && <p className="text-xs text-zinc-400">Waiting for a browser slot…</p>}
      {r.error && (
        <div className="rounded-md bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-200 ring-1 ring-rose-500/25">
          {r.errorStepId && getStep(definition.steps, r.errorStepId) && (
            <button type="button" onClick={() => onSelectStep(r.errorStepId!)} className="mb-0.5 block cursor-pointer font-medium text-rose-100 underline decoration-rose-400/50 underline-offset-2">
              {stepTitle(getStep(definition.steps, r.errorStepId)!)}
            </button>
          )}
          {r.error}
        </div>
      )}
      {r.message && !r.error && <p className="text-xs text-zinc-300">{r.message}</p>}

      <StepTimeline
        dense
        steps={r.steps}
        errorStepId={r.errorStepId}
        selectedStepId={selectedId}
        onSelect={(s) => {
          if (getStep(definition.steps, s.stepId)) onSelectStep(s.stepId);
        }}
      />

      {Object.keys(r.outputs ?? {}).length > 0 && (
        <div className="rounded-lg border border-zinc-800 p-2.5">
          <h4 className="mb-1.5 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Outputs</h4>
          <KeyValues values={r.outputs} empty="" />
        </div>
      )}
      {r.logs.length > 0 && (
        <details className="rounded-lg border border-zinc-800">
          <summary className="cursor-pointer px-2.5 py-1.5 text-xs font-medium text-zinc-300">
            Logs <Badge tone="neutral">{r.logs.length}</Badge>
          </summary>
          <div className="max-h-64 overflow-auto border-t border-zinc-800 p-2 font-mono text-[11px] leading-relaxed">
            {r.logs.map((l, i) => (
              <div key={i} className={l.level === 'error' ? 'text-rose-300' : l.level === 'warn' ? 'text-amber-200' : 'text-zinc-400'}>
                {l.message}
              </div>
            ))}
          </div>
        </details>
      )}
      {r.traceId && (
        <div className="flex items-center gap-2 text-[11px] text-zinc-500">
          Trace
          <Link to={`/apm/traces/${r.traceId}`} className="font-mono text-zinc-400 hover:text-accent-300">
            {r.traceId.slice(0, 16)}…
          </Link>
          <CopyButton text={r.traceId} size="xs" />
        </div>
      )}
    </div>
  );
}
