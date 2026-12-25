import { useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  ArrowRight,
  Ban,
  CircleX,
  Download,
  EllipsisVertical,
  FileText,
  GitCompare,
  Hourglass,
  LoaderCircle,
  Pencil,
  Play,
  RefreshCw,
  TimerOff,
  Waypoints,
  Workflow,
} from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { RPA_PRIORITIES, type RpaRunDetail, type RpaRunDiff, type RpaRunLog } from '@shared/rpa';
import { DescriptionList, PageHeader, QueryState, SectionCard } from '../../components/data';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime, formatMs, relativeTime, pluralize } from '../../lib/format';
import { useDocumentTitle, useLocations } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { fileUrl, isActive, rpaApi, useRpaDatasets, useRpaRun } from './api';
import { ApprovalCard, ApprovalStatusBadge } from './Approvals';
import { InputValuesForm } from './InputsForm';
import { KeyValues, RpaNav, RunStatusBadge, TriggerLabel, ValueText, formatRunMs } from './parts';
import { StepTimeline } from './Timeline';

export default function RunDetail() {
  const { id } = useParams<{ id: string }>();
  const run = useRpaRun(id);
  return <QueryState query={run}>{(r) => <RunPage key={r.id} run={r} />}</QueryState>;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

/** Where the run came from, with links to the alert, queue item, dataset or earlier run. */
function triggerDetail(run: RpaRunDetail): ReactNode {
  const d = run.triggerDetail ?? {};
  const by = str(d.by);
  switch (run.trigger) {
    case 'schedule':
      return str(d.scheduledFor) ? <>Scheduled for {formatDateTime(String(d.scheduledFor))}</> : null;
    case 'webhook':
      return str(d.ip) ? <>Called from {String(d.ip)}</> : null;
    case 'alert':
      return str(d.alertId) ? (
        <Link to={`/alerts/${String(d.alertId)}`} className="text-accent-300 hover:text-accent-200">
          {str(d.summary) ?? 'The alert'}
        </Link>
      ) : null;
    case 'queue':
      return str(d.queueId) ? (
        <Link to={`/rpa/queues/${String(d.queueId)}`} className="text-accent-300 hover:text-accent-200">
          Item {str(d.reference) ?? ''}
          {typeof d.attempt === 'number' && d.attempt > 1 ? ` (attempt ${d.attempt})` : ''}
        </Link>
      ) : null;
    case 'dataset':
      return str(d.datasetId) ? (
        <Link to={`/rpa/datasets/${String(d.datasetId)}`} className="text-accent-300 hover:text-accent-200">
          {str(d.datasetName) ?? 'Dataset'}
          {str(d.key) ? ` · row ${String(d.key)}` : ''}
        </Link>
      ) : null;
    case 'retry':
      return str(d.previousRun) ? (
        <Link to={`/rpa/runs/${String(d.previousRun)}`} className="text-accent-300 hover:text-accent-200">
          Automatic retry of #{String(d.previousNumber ?? '')}
        </Link>
      ) : null;
    case 'rerun':
      return run.rerunOf ? (
        <Link to={`/rpa/runs/${run.rerunOf}`} className="text-accent-300 hover:text-accent-200">
          Re-run of #{String(d.rerunOf ?? '')}
          {by ? ` by ${by}` : ''}
        </Link>
      ) : null;
    default:
      return by ? <>by {by}</> : null;
  }
}

const priorityLabel = (p: number) => (p >= RPA_PRIORITIES.high ? 'High' : p <= RPA_PRIORITIES.low ? 'Low' : 'Normal');

function RunPage({ run }: { run: RpaRunDetail }) {
  useDocumentTitle(`${run.botName} #${run.number}`);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canAct = useCan('responder');
  const locations = useLocations();
  const active = isActive(run.status);
  const debug = run.trigger === 'debug';
  const final = !active;
  const [selected, setSelected] = useState<string | null>(null);
  const [rerunOpen, setRerunOpen] = useState(false);
  const [busy, setBusy] = useState<'cancel' | 'rerun' | null>(null);

  const diff = useQuery({
    queryKey: ['rpa', 'run', run.id, 'diff'],
    queryFn: () => rpaApi.runDiff(run.id),
    enabled: final && !debug && run.status !== 'cancelled',
    staleTime: Infinity,
  });

  const cancel = async () => {
    if (!(await confirmDialog({ title: `Cancel run #${run.number}?`, message: 'The bot stops after its current step. Steps already done are not undone.', confirmLabel: 'Cancel run', danger: true })))
      return;
    setBusy('cancel');
    try {
      await rpaApi.cancelRun(run.id);
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success('Run cancelled');
    } catch (err) {
      toast.error('Could not cancel the run', { description: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const rerun = async (inputs?: Record<string, unknown>) => {
    setBusy('rerun');
    try {
      const next = await rpaApi.rerun(run.id, inputs);
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success(`Run #${next.number} started`);
      setRerunOpen(false);
      navigate(`/rpa/runs/${next.id}`);
    } catch (err) {
      toast.error('Could not start the run', { description: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const failedStep = useMemo(() => {
    const failed = run.steps.filter((s) => s.status === 'failed');
    return failed.find((s) => s.stepId === run.errorStepId) ?? failed[failed.length - 1] ?? null;
  }, [run.steps, run.errorStepId]);

  const goToStep = (seq: number, stepId: string) => {
    setSelected(stepId);
    document.querySelector(`[data-seq="${seq}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const location = run.locationId ? (locations.data?.find((l) => l.id === run.locationId)?.name ?? run.locationId) : 'Built-in';
  const pending = run.approvals.filter((a) => a.status === 'pending');
  const decided = run.approvals.filter((a) => a.status !== 'pending');
  const inputDefs = run.definition?.inputs ?? [];

  const menu: MenuItem[] = [
    { label: 'Open the bot', icon: <Workflow />, href: `/rpa/bots/${run.botId}` },
    ...(run.traceId ? ([{ label: 'Logs of this run', icon: <FileText />, href: `/logs?q=${encodeURIComponent(`trace_id:${run.traceId}`)}` }] as MenuItem[]) : []),
    ...(canAct && final && inputDefs.length ? ([{ label: 'Re-run with other inputs…', icon: <Pencil />, onClick: () => setRerunOpen(true) }] as MenuItem[]) : []),
  ];

  return (
    <div>
      <PageHeader
        back={{ to: `/rpa/bots/${run.botId}?tab=runs`, label: run.botName }}
        title={
          <span>
            {run.botName} <span className="text-zinc-500">#{run.number}</span>
          </span>
        }
        meta={
          <>
            <RunStatusBadge status={run.status} />
            {run.slaBreached && (
              <Badge tone="rose" icon={<TimerOff />}>
                Missed its SLA
              </Badge>
            )}
            {debug ? <Badge tone="violet">Designer test · draft</Badge> : run.version && <Badge tone="neutral">v{run.version}</Badge>}
            {run.attempt > 1 && <Badge tone="amber">Attempt {run.attempt}</Badge>}
            <span className="flex items-center gap-1.5 text-xs">
              <TriggerLabel trigger={run.trigger} />
              {triggerDetail(run) && <span className="text-zinc-400">· {triggerDetail(run)}</span>}
            </span>
          </>
        }
        actions={
          <>
            {run.traceId && (
              <ButtonLink to={`/apm/traces/${run.traceId}`} icon={<Waypoints />} title="Every step as a span, with the HTTP calls the bot made">
                Trace
              </ButtonLink>
            )}
            {canAct && active && (
              <Button variant="danger" icon={<Ban />} loading={busy === 'cancel'} onClick={() => void cancel()}>
                Cancel run
              </Button>
            )}
            {canAct && final && (
              <Button variant="primary" icon={<RefreshCw />} loading={busy === 'rerun'} onClick={() => void rerun()} title="Run again with the same version and inputs">
                Re-run
              </Button>
            )}
            <Menu
              items={menu}
              trigger={({ toggle }) => (
                <IconButton label="More actions" variant="secondary" onClick={toggle}>
                  <EllipsisVertical />
                </IconButton>
              )}
            />
          </>
        }
      />
      <RpaNav />

      <div className="flex flex-col gap-4">
        <Outcome run={run} failedStep={failedStep} diff={diff.data} onGoToStep={goToStep} />

        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
          <div className="flex min-w-0 flex-col gap-4">
            {pending.map((a) => (
              <ApprovalCard key={a.id} approval={a} showBot={false} />
            ))}

            <SectionCard
              title="Steps"
              description={
                run.status === 'waiting'
                  ? `${run.steps.length} step records so far.`
                  : active
                    ? 'Updates live while the run is going.'
                    : `${run.steps.length} step records${run.steps.some((s) => s.healed) ? ', some matched by a fallback selector (healed)' : ''}.`
              }
              bodyClassName="px-2 py-2"
            >
              <StepTimeline steps={run.steps} errorStepId={run.errorStepId} selectedStepId={selected} onSelect={(s) => setSelected(s.stepId)} waiting={run.status === 'waiting'} />
            </SectionCard>

            <SectionCard title="Log" description="Messages from the bot's Log steps and the engine." bodyClassName="p-0">
              <LogList logs={run.logs} startedAt={run.startedAt ?? run.queuedAt} onSeq={(seq) => {
                const s = run.steps.find((x) => x.seq === seq);
                if (s) goToStep(s.seq, s.stepId);
              }} />
            </SectionCard>

            {diff.data?.baseRun && <Comparison diff={diff.data} onGoToStep={goToStep} />}
          </div>

          <div className="flex flex-col gap-4">
            <SectionCard title="Details">
              <DescriptionList
                items={[
                  ['Bot', <Link to={`/rpa/bots/${run.botId}`} className="text-zinc-100 hover:text-accent-200">{run.botName}</Link>],
                  ['Version', debug ? 'Draft (designer test)' : run.version ? `v${run.version}` : '—'],
                  ['Started by', run.createdByName ?? <TriggerLabel trigger={run.trigger} />],
                  ['Queued', <span title={formatDateTime(run.queuedAt)}>{relativeTime(run.queuedAt)}</span>],
                  run.startedAt && ['Started', <span title={formatDateTime(run.startedAt)}>{formatDateTime(run.startedAt)}</span>],
                  run.finishedAt && ['Finished', <span title={formatDateTime(run.finishedAt)}>{formatDateTime(run.finishedAt)}</span>],
                  ['Duration', run.durationMs !== null ? formatRunMs(run.durationMs) : active ? <span className="text-sky-300">Running…</span> : '—'],
                  ['Location', location],
                  ['Priority', priorityLabel(run.priority)],
                  run.traceId && ['Trace', <Link to={`/apm/traces/${run.traceId}`} className="font-mono text-xs text-accent-300 hover:text-accent-200">{run.traceId.slice(0, 16)}…</Link>],
                ]}
              />
            </SectionCard>

            <SectionCard title="Inputs">
              <KeyValues values={run.inputs} empty="No inputs." />
            </SectionCard>
            <SectionCard title="Outputs">
              <KeyValues values={run.outputs} empty={active ? 'Set when the run finishes.' : 'No outputs.'} />
            </SectionCard>

            {run.files.length > 0 && (
              <SectionCard title="Files" description="Downloaded by the bot during the run." bodyClassName="p-2">
                <ul className="flex flex-col">
                  {run.files.map((f) => (
                    <li key={f.id}>
                      <a href={fileUrl(f.id)} download={f.name} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-zinc-800/60">
                        <Download className="size-3.5 shrink-0 text-zinc-500" />
                        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-zinc-200">{f.name}</span>
                        <span className="tabular text-xs text-zinc-500">{formatBytes(f.size)}</span>
                      </a>
                    </li>
                  ))}
                </ul>
              </SectionCard>
            )}

            {run.retries.length > 1 && (
              <SectionCard title="Attempts" bodyClassName="p-2">
                <ol className="flex flex-col">
                  {run.retries.map((r) => (
                    <li key={r.id}>
                      <Link
                        to={`/rpa/runs/${r.id}`}
                        className={clsx('flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-zinc-800/60', r.id === run.id && 'bg-accent-500/10')}
                      >
                        <span className="w-20 text-zinc-400">Attempt {r.attempt}</span>
                        <span className="tabular text-zinc-500">#{r.number}</span>
                        <RunStatusBadge status={r.status} className="ml-auto" />
                      </Link>
                    </li>
                  ))}
                </ol>
              </SectionCard>
            )}

            {decided.length > 0 && (
              <SectionCard title="Approvals" bodyClassName="p-2">
                <ul className="flex flex-col gap-1">
                  {decided.map((a) => (
                    <li key={a.id} className="rounded-md px-2 py-1.5 text-sm">
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-zinc-200">{a.title}</span>
                        <ApprovalStatusBadge status={a.status} />
                      </div>
                      <p className="mt-0.5 text-xs text-zinc-500">
                        {a.decidedByName ?? 'Nobody'}
                        {a.decidedAt ? ` · ${relativeTime(a.decidedAt)}` : ''}
                        {a.comment ? ` · “${a.comment}”` : ''}
                      </p>
                    </li>
                  ))}
                </ul>
              </SectionCard>
            )}
          </div>
        </div>
      </div>

      {rerunOpen && <RerunModal run={run} busy={busy === 'rerun'} onClose={() => setRerunOpen(false)} onRun={(inputs) => void rerun(inputs)} />}
    </div>
  );
}

/** The headline: why it failed and where, what it waits for, or how far it got. */
function Outcome({
  run,
  failedStep,
  diff,
  onGoToStep,
}: {
  run: RpaRunDetail;
  failedStep: RpaRunDetail['steps'][number] | null;
  diff: RpaRunDiff | undefined;
  onGoToStep: (seq: number, stepId: string) => void;
}) {
  const designerLink = (stepId: string) => `/rpa/bots/${run.botId}?tab=designer&step=${encodeURIComponent(stepId.split('/')[0])}`;
  if (run.status === 'failed' || run.status === 'timed_out') {
    const timedOut = run.status === 'timed_out';
    return (
      <Card className={clsx('flex gap-3 px-4 py-3.5', timedOut ? 'border-orange-500/30 bg-orange-500/[0.05]' : 'border-rose-500/30 bg-rose-500/[0.05]')}>
        {timedOut ? <TimerOff className="mt-0.5 size-5 shrink-0 text-orange-300" /> : <CircleX className="mt-0.5 size-5 shrink-0 text-rose-300" />}
        <div className="min-w-0 flex-1">
          <p className={clsx('text-sm font-medium', timedOut ? 'text-orange-100' : 'text-rose-100')}>
            {timedOut ? 'The run took longer than its timeout' : 'The run failed'}
            {failedStep && (
              <>
                {' '}
                at{' '}
                <button type="button" onClick={() => onGoToStep(failedStep.seq, failedStep.stepId)} className="cursor-pointer underline decoration-dotted underline-offset-2 hover:text-zinc-50">
                  {failedStep.label}
                </button>
              </>
            )}
          </p>
          {run.error && <p className="mt-1 text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-300">{run.error}</p>}
          {diff?.firstDifference && diff.baseRun && (
            <p className="mt-2 flex items-start gap-1.5 text-xs text-zinc-400">
              <GitCompare className="mt-px size-3.5 shrink-0 text-zinc-500" />
              <span>
                Compared with the last success (
                <Link to={`/rpa/runs/${diff.baseRun.id}`} className="text-zinc-200 hover:text-accent-200">
                  #{diff.baseRun.number}
                </Link>
                ): {diff.firstDifference.message}.
              </span>
            </p>
          )}
        </div>
        {(failedStep || run.errorStepId) && (
          <ButtonLink to={designerLink(failedStep?.stepId ?? run.errorStepId!)} size="sm" icon={<Pencil />} className="self-start">
            Fix in designer
          </ButtonLink>
        )}
      </Card>
    );
  }
  if (run.status === 'waiting') {
    return (
      <Card className="flex items-center gap-3 border-amber-500/30 bg-amber-500/[0.05] px-4 py-3">
        <Hourglass className="size-5 shrink-0 text-amber-300" />
        <p className="text-sm text-amber-100">Paused for an approval. The bot continues from where it stopped once someone decides.</p>
      </Card>
    );
  }
  if (run.status === 'running' || run.status === 'queued') {
    const last = run.steps[run.steps.length - 1];
    return (
      <Card className="flex items-center gap-3 border-sky-500/25 bg-sky-500/[0.04] px-4 py-3">
        {run.status === 'running' ? <LoaderCircle className="size-5 shrink-0 animate-spin text-sky-300" /> : <Play className="size-5 shrink-0 text-zinc-400" />}
        <p className="text-sm text-zinc-200">
          {run.status === 'queued' ? 'Waiting for a free slot on its location.' : last ? <>Working on <span className="text-sky-200">{last.label}</span> · {pluralize(run.stepsDone, 'step')} done</> : 'Starting…'}
        </p>
      </Card>
    );
  }
  if (run.status === 'cancelled') {
    return (
      <Card className="flex items-center gap-3 px-4 py-3">
        <Ban className="size-5 shrink-0 text-zinc-400" />
        <p className="text-sm text-zinc-300">{run.error ?? run.message ?? 'The run was cancelled.'}</p>
      </Card>
    );
  }
  return run.message ? (
    <Card className="flex items-center gap-3 border-emerald-500/25 bg-emerald-500/[0.04] px-4 py-3">
      <ArrowRight className="size-4 shrink-0 text-emerald-300" />
      <p className="text-sm text-zinc-200">{run.message}</p>
    </Card>
  ) : null;
}

const LEVEL_STYLE: Record<RpaRunLog['level'], string> = {
  info: 'text-zinc-500',
  warn: 'text-amber-300',
  error: 'text-rose-300',
};

function LogList({ logs, startedAt, onSeq }: { logs: RpaRunLog[]; startedAt: string; onSeq: (seq: number) => void }) {
  if (!logs.length) return <p className="px-4 py-4 text-sm text-zinc-500">Nothing logged.</p>;
  const t0 = Date.parse(startedAt);
  return (
    <ol className="max-h-96 overflow-y-auto py-1.5 font-mono text-[12px] leading-5">
      {logs.map((l, i) => {
        const offset = Date.parse(l.at) - t0;
        return (
          <li key={i} className={clsx('flex gap-3 px-4 py-0.5 hover:bg-zinc-900/70', l.level === 'error' && 'bg-rose-500/[0.04]')}>
            <span className="w-16 shrink-0 text-right text-zinc-600 tabular-nums" title={formatDateTime(l.at)}>
              +{formatRunMs(Math.max(0, offset))}
            </span>
            <span className={clsx('w-10 shrink-0 uppercase', LEVEL_STYLE[l.level])}>{l.level}</span>
            <span className={clsx('min-w-0 flex-1 break-words whitespace-pre-wrap', l.level === 'error' ? 'text-rose-200' : l.level === 'warn' ? 'text-amber-100' : 'text-zinc-300')}>
              {l.message}
            </span>
            {l.seq !== null && (
              <button type="button" onClick={() => onSeq(l.seq!)} className="shrink-0 cursor-pointer text-zinc-600 hover:text-accent-300" title="Show the step">
                step {l.seq}
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Comparison({ diff, onGoToStep }: { diff: RpaRunDiff; onGoToStep: (seq: number, stepId: string) => void }) {
  const changed = diff.outputs.filter((o) => JSON.stringify(o.value) !== JSON.stringify(o.baseValue));
  const deltas = [...diff.stepDeltas].sort((a, b) => Math.abs(b.durationMs - b.baseDurationMs) - Math.abs(a.durationMs - a.baseDurationMs)).slice(0, 5);
  const d = diff.durationDeltaMs;
  if (!diff.firstDifference && !changed.length && !deltas.length && (d === null || Math.abs(d) < 1000)) return null;
  const base = diff.baseRun!;
  return (
    <SectionCard
      title={
        <span>
          Compared with run{' '}
          <Link to={`/rpa/runs/${base.id}`} className="text-accent-300 hover:text-accent-200">
            #{base.number}
          </Link>
        </span>
      }
      description="The last successful run before this one."
      icon={<GitCompare className="size-4" />}
    >
      <div className="flex flex-col gap-4 text-sm">
        {diff.firstDifference && (
          <p className="text-zinc-300">
            First difference:{' '}
            <button type="button" className="cursor-pointer text-zinc-100 underline decoration-dotted underline-offset-2 hover:text-accent-200" onClick={() => onGoToStep(diff.firstDifference!.seq, diff.firstDifference!.stepId)}>
              {diff.firstDifference.message}
            </button>
          </p>
        )}
        {d !== null && Math.abs(d) >= 1000 && (
          <p className="text-zinc-300">
            Took <span className={d > 0 ? 'text-amber-300' : 'text-emerald-300'}>{formatRunMs(Math.abs(d))} {d > 0 ? 'longer' : 'less'}</span>.
          </p>
        )}
        {changed.length > 0 && (
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Outputs that changed</div>
            <dl className="grid grid-cols-[minmax(6rem,auto)_1fr_1fr] gap-x-4 gap-y-1.5 text-xs">
              <span />
              <span className="text-zinc-500">This run</span>
              <span className="text-zinc-500">#{base.number}</span>
              {changed.map((o) => (
                <div key={o.name} className="contents">
                  <dt className="font-mono text-zinc-500">{o.name}</dt>
                  <dd className="min-w-0">
                    <ValueText value={o.value} />
                  </dd>
                  <dd className="min-w-0 opacity-70">
                    <ValueText value={o.baseValue} />
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        {deltas.length > 0 && (
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Biggest timing changes</div>
            <ul className="flex flex-col gap-1 text-xs">
              {deltas.map((s) => {
                const delta = s.durationMs - s.baseDurationMs;
                return (
                  <li key={s.stepId} className="flex items-center gap-3">
                    <span className="min-w-0 flex-1 truncate text-zinc-300">{s.label}</span>
                    <span className="tabular text-zinc-500">
                      {formatMs(s.baseDurationMs)} → {formatMs(s.durationMs)}
                    </span>
                    <span className={clsx('tabular w-16 text-right', delta > 0 ? 'text-amber-300' : 'text-emerald-300')}>
                      {delta > 0 ? '+' : '−'}
                      {formatMs(Math.abs(delta))}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function RerunModal({ run, busy, onClose, onRun }: { run: RpaRunDetail; busy: boolean; onClose: () => void; onRun: (inputs: Record<string, unknown>) => void }) {
  const datasets = useRpaDatasets();
  const [values, setValues] = useState<Record<string, unknown>>(run.inputs);
  const defs = run.definition?.inputs ?? [];
  const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(run.inputs[k])));
  return (
    <Modal
      open
      onClose={onClose}
      title={`Re-run #${run.number} with other inputs`}
      description={run.version ? `Runs version ${run.version} again.` : 'Runs the same draft again.'}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<RefreshCw />} loading={busy} onClick={() => onRun(changed)}>
            Re-run
          </Button>
        </>
      }
    >
      <InputValuesForm inputs={defs} values={values} onChange={setValues} datasets={datasets.data ?? []} vaultNames={[]} />
    </Modal>
  );
}
