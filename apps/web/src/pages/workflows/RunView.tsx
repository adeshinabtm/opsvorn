import clsx from 'clsx';
import { ArrowUpRight, Ban, ChevronDown, ChevronRight, CircleAlert, Flame, Hourglass, RotateCcw, Siren, StepForward } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ACTION_MAP, ACTIVE_RUN_STATUSES, childLists, CONTROL_STEPS, stepTitle, type RunDetail, type RunStepRecord, type StepStatus, type WorkflowStep } from '@shared/workflows';
import { DescriptionList, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard } from '../../components/data';
import { Menu } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { RUN_INVALIDATE, useRun, wfApi } from './api';
import { ApprovalCard } from './ApprovalCard';
import { JsonView, runHref, RunStatusBadge, shortDuration, StepGlyph, StepStatusIcon, stepStatusLabel, TriggerBadge, workflowHref } from './common';

export default function RunViewPage() {
  const { runId } = useParams();
  const run = useRun(runId);
  useDocumentTitle(run.data ? `Run #${run.data.number} · ${run.data.workflowName}` : 'Workflow run');
  if (run.error instanceof ApiError && run.error.status === 404) return <NotFound />;
  if (run.error && !run.data) return <ErrorState error={run.error} onRetry={() => void run.refetch()} />;
  if (!run.data) return <LoadingState />;
  return <RunView run={run.data} />;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const FINAL_OK = new Set(['succeeded', 'skipped']);

function RunView({ run }: { run: RunDetail }) {
  const navigate = useNavigate();
  const canAct = useCan('responder');
  const active = ACTIVE_RUN_STATUSES.includes(run.status);
  const now = useNow(active);
  const rows = useMemo(() => new Map(run.steps.map((s) => [s.path, s])), [run.steps]);
  const pending = run.approvals.filter((a) => a.status === 'pending');
  const cancel = useAction(() => wfApi.cancel(run.id), { invalidate: RUN_INVALIDATE, success: 'Run cancelled' });
  const rerun = useAction((v: { fromStep?: string; latest?: boolean }) => wfApi.rerun(run.id, v), {
    invalidate: RUN_INVALIDATE,
    success: (r) => `Run #${r.number} started`,
    onSuccess: (r) => navigate(runHref(r.id)),
  });
  const started = run.startedAt ?? run.createdAt;
  const duration = run.durationMs ?? (active ? now - new Date(started).getTime() : null);

  // A run can restart from a top-level step when every step before it finished cleanly.
  const restartable = useMemo(() => {
    const out = new Set<string>();
    if (active) return out;
    for (const s of run.definition.steps) {
      const r = rows.get(s.id);
      if (!s.disabled && r && !FINAL_OK.has(r.status) && !r.handled) {
        out.add(s.id);
        break;
      }
      if (!s.disabled && (!r || !(FINAL_OK.has(r.status) || r.handled))) break;
    }
    return out;
  }, [active, run.definition.steps, rows]);

  return (
    <>
      <PageHeader
        back={{ to: workflowHref(run.workflowId), label: run.workflowName }}
        title={
          <span className="flex items-center gap-2">
            Run #{run.number}
            <span className="font-normal text-zinc-500">·</span>
            <Link to={workflowHref(run.workflowId)} className="truncate font-normal text-zinc-300 hover:text-zinc-50">
              {run.workflowName}
            </Link>
          </span>
        }
        meta={
          <>
            <RunStatusBadge status={run.status} approvals={run.pendingApprovals} />
            <TriggerBadge type={run.triggerKind} />
            <span className="max-w-[28rem] truncate text-xs text-zinc-400" title={run.triggerLabel}>
              {run.triggerLabel}
            </span>
            <Badge>v{run.version}</Badge>
            <span className="text-xs text-zinc-500">
              {run.startedBy && !run.triggerLabel.includes(run.startedBy) ? `by ${run.startedBy} · ` : ''}
              <RelativeTime value={run.createdAt} /> · {run.status === 'waiting' ? 'waiting for ' : active ? 'running for ' : 'took '}
              <span className="tabular text-zinc-300">{shortDuration(duration)}</span>
            </span>
          </>
        }
        actions={
          <>
            {run.alertId && (
              <ButtonLink to={`/alerts/${run.alertId}`} icon={<Siren />} variant="ghost">
                Alert #{run.alertId}
              </ButtonLink>
            )}
            {run.incidentId && (
              <ButtonLink to={`/incidents/${run.incidentId}`} icon={<Flame />} variant="ghost">
                Incident
              </ButtonLink>
            )}
            {canAct && active && (
              <Button
                variant="danger"
                icon={<Ban />}
                loading={cancel.isPending}
                onClick={async () => {
                  if (await confirmDialog({ title: `Cancel run #${run.number}?`, message: 'Steps in progress are stopped and pending approvals are closed. Finished steps are not undone.', confirmLabel: 'Cancel run', danger: true })) cancel.mutate();
                }}
              >
                Cancel run
              </Button>
            )}
            {canAct && !active && (
              <Menu
                width="w-64"
                trigger={({ toggle, open }) => (
                  <Button icon={<RotateCcw />} onClick={toggle} aria-expanded={open} loading={rerun.isPending}>
                    Re-run
                    <ChevronDown className="size-3.5 text-zinc-500" />
                  </Button>
                )}
                items={[
                  { label: `Re-run version ${run.version}`, icon: <RotateCcw />, onClick: () => rerun.mutate({}), hint: 'same trigger' },
                  { label: 'Re-run with the latest version', icon: <ArrowUpRight />, onClick: () => rerun.mutate({ latest: true }) },
                  ...[...restartable].map((id) => ({ label: `Restart from “${stepTitle(run.definition.steps.find((s) => s.id === id)!)}”`, icon: <StepForward />, onClick: () => rerun.mutate({ fromStep: id }) })),
                ]}
              />
            )}
          </>
        }
      />

      {run.error && run.status !== 'succeeded' && (
        <div className="mb-4 flex items-start gap-3 rounded-xl border border-rose-500/30 bg-rose-500/[0.06] px-4 py-3">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-rose-400" />
          <div className="min-w-0 text-[13px] break-words text-rose-100/90">{run.error}</div>
        </div>
      )}
      {pending.length > 0 && (
        <div className="mb-4 space-y-3">
          {pending.map((a) => (
            <ApprovalCard key={a.id} a={a} />
          ))}
        </div>
      )}
      {run.status === 'queued' && (
        <div className="mb-4 flex items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-3 text-[13px] text-zinc-400">
          <Hourglass className="size-4 text-zinc-500" />
          Queued: the workflow already has its maximum number of runs in progress, or the runner is picking it up.
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <Card className="min-w-0 p-2">
          <div className="flex items-center justify-between px-2 pt-1 pb-2">
            <h2 className="text-[13px] font-semibold text-zinc-200">Steps</h2>
            <span className="text-xs text-zinc-500">{summarize(run.steps)}</span>
          </div>
          {run.definition.steps.length ? (
            <StepList steps={run.definition.steps} prefix="" rows={rows} run={run} restartable={restartable} onRestart={canAct ? (id) => rerun.mutate({ fromStep: id }) : undefined} />
          ) : (
            <p className="px-2 pb-3 text-xs text-zinc-500">This version has no steps.</p>
          )}
        </Card>
        <div className="space-y-4">
          <SectionCard title="Run">
            <DescriptionList
              items={[
                ['Status', <RunStatusBadge key="s" status={run.status} approvals={run.pendingApprovals} />],
                ['Queued', <span key="q" title={formatDateTime(run.createdAt)}>{formatDateTime(run.createdAt, { second: '2-digit' })}</span>],
                run.startedAt && ['Started', formatDateTime(run.startedAt, { second: '2-digit' })],
                run.finishedAt && ['Finished', formatDateTime(run.finishedAt, { second: '2-digit' })],
                ['Duration', <span key="d" className="tabular">{shortDuration(duration)}</span>],
                ['Version', <Link key="v" to={workflowHref(run.workflowId)} className="hover:text-zinc-50">v{run.version}</Link>],
                run.startedBy && ['Started by', run.startedBy],
                run.rerunOf && ['Re-run of', <Link key="r" to={runHref(run.rerunOf)} className="text-accent-300 hover:text-accent-200">earlier run</Link>],
                run.rerunFrom && ['Restarted at', <code key="f" className="font-mono text-xs">{run.rerunFrom}</code>],
              ]}
            />
          </SectionCard>
          <SectionCard title="Trigger payload" description="Available to steps as trigger.*">
            <JsonView value={run.trigger} maxHeight="max-h-96" />
          </SectionCard>
          {run.approvals.some((a) => a.status !== 'pending') && (
            <SectionCard title="Decisions">
              <div className="space-y-3">
                {run.approvals
                  .filter((a) => a.status !== 'pending')
                  .map((a) => (
                    <ApprovalCard key={a.id} a={a} />
                  ))}
              </div>
            </SectionCard>
          )}
        </div>
      </div>
    </>
  );
}

function summarize(steps: RunStepRecord[]): string {
  const by = (s: string) => steps.filter((x) => x.status === s).length;
  const handled = steps.filter((x) => x.status === 'failed' && x.handled).length;
  const failed = by('failed') - handled;
  const parts = [
    by('succeeded') && `${by('succeeded')} succeeded`,
    failed && `${failed} failed`,
    handled && `${handled} error${handled === 1 ? '' : 's'} handled`,
    by('running') && `${by('running')} running`,
    by('waiting') && `${by('waiting')} waiting`,
    by('skipped') && `${by('skipped')} skipped`,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'not started';
}

interface ListProps {
  steps: WorkflowStep[];
  prefix: string;
  rows: Map<string, RunStepRecord>;
  run: RunDetail;
  restartable: Set<string>;
  onRestart?: (id: string) => void;
  dim?: boolean;
}

function StepList({ steps, prefix, ...rest }: ListProps) {
  return (
    <ol className="relative">
      {steps.map((s, i) => (
        <StepNode key={s.id} step={s} path={prefix ? `${prefix}/${s.id}` : s.id} last={i === steps.length - 1} topLevel={!prefix} {...rest} />
      ))}
    </ol>
  );
}

function kindLabel(step: WorkflowStep): string {
  if (step.kind === 'action') return ACTION_MAP[step.action]?.label ?? step.action;
  return CONTROL_STEPS.find((c) => c.kind === step.kind)?.label ?? step.kind;
}

function StepNode({ step, path, last, topLevel, rows, run, restartable, onRestart, dim }: Omit<ListProps, 'steps' | 'prefix'> & { step: WorkflowStep; path: string; last: boolean; topLevel: boolean }) {
  const row = rows.get(path);
  const status = row?.status ?? 'pending';
  const [open, setOpen] = useState<boolean | null>(null);
  // Errors the run recovered from stay folded once it succeeded; their badge still shows them.
  const shownFailure = (status === 'failed' && !(row?.handled && run.status === 'succeeded')) || status === 'rejected';
  const expanded = open ?? (shownFailure || (status === 'waiting' && step.kind !== 'approval'));
  const approval = step.kind === 'approval' ? run.approvals.filter((a) => a.path === path) : [];
  const children = childLists(step);
  const out = (row?.output ?? null) as Record<string, unknown> | null;
  const taken = (key: string, label: string): boolean | null => {
    if (!row || !out) return null;
    if (step.kind === 'if') return out.branch === key;
    if (step.kind === 'switch') return key === 'default' ? out.case === 'default' : out.case === label;
    if (key === 'error') return row.handled || rows.has(`${path}!/${(step.errorSteps ?? [])[0]?.id}`);
    return true;
  };
  const named = step.name?.trim() && step.name.trim() !== kindLabel(step);
  const muted = dim || status === 'pending' || status === 'skipped';

  return (
    <li className="relative pl-7">
      {!last && <span className="absolute top-7 bottom-0 left-[11px] w-px bg-zinc-800" aria-hidden />}
      <span className="absolute top-2.5 left-1 grid size-[15px] place-items-center bg-zinc-900">
        <StepStatusIcon status={status} />
      </span>
      <button
        type="button"
        onClick={() => setOpen(!expanded)}
        className={clsx('group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-zinc-800/50', muted && 'opacity-55')}
        aria-expanded={expanded}
      >
        <StepGlyph step={step} size="sm" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-[13px] font-medium text-zinc-100">{stepTitle(step)}</span>
            {row?.handled && <Badge tone="amber">error handled</Badge>}
            {row && row.attempt > 1 && <Badge tone="slate">attempt {row.attempt}</Badge>}
          </span>
          <span className="block truncate text-[11.5px] text-zinc-500">
            {named ? `${kindLabel(step)} · ` : ''}
            <code className="font-mono">{step.id}</code>
            {status === 'pending' ? ' · did not run' : status !== 'succeeded' ? ` · ${stepStatusLabel(status).toLowerCase()}` : ''}
            {row?.wakeAt && status === 'waiting' && step.kind === 'wait' && (
              <>
                {' '}
                · resumes <RelativeTime value={row.wakeAt} />
              </>
            )}
            {row?.error && !expanded && <span className="text-rose-300/80"> · {row.error}</span>}
          </span>
        </span>
        <span className="tabular shrink-0 text-[11.5px] text-zinc-500">{row?.durationMs !== null && row?.durationMs !== undefined ? shortDuration(row.durationMs) : ''}</span>
        {expanded ? <ChevronDown className="size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-600 group-hover:text-zinc-400" />}
      </button>

      {expanded && (
        <div className="mt-1 mb-2 ml-2 space-y-2">
          {!row && <p className="px-2 text-xs text-zinc-500">{run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled' ? 'This step did not run.' : 'Not reached yet.'}</p>}
          {row?.error && (
            <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap text-rose-200">{row.error}</div>
          )}
          {approval.map((a) =>
            a.status === 'pending' ? (
              <p key={a.id} className="px-2 text-xs text-amber-200/80">
                Waiting for a decision. Approve or reject it at the top of this page.
              </p>
            ) : (
              <ApprovalCard key={a.id} a={a} />
            ),
          )}
          {row && row.input !== null && row.input !== undefined && step.kind !== 'approval' && <JsonView label="Input" value={row.input} maxHeight="max-h-60" />}
          {row && row.output !== null && row.output !== undefined && <JsonView label={`Output · steps.${step.id}.output`} value={row.output} maxHeight="max-h-60" />}
          {row && row.logs.length > 0 && <Logs logs={row.logs} />}
          {onRestart && topLevel && restartable.has(step.id) && (
            <Button size="xs" icon={<StepForward />} onClick={() => onRestart(step.id)}>
              Restart the run from this step
            </Button>
          )}
        </div>
      )}

      {step.kind === 'foreach' ? (
        <Iterations step={step} path={path} rows={rows} run={run} restartable={restartable} dim={muted} />
      ) : (
        children.map((c) => {
          const t = taken(c.key, c.label);
          const prefix = c.key === 'error' ? `${path}!` : path;
          return (
            <div key={c.key} className="mb-1 ml-2">
              <div className={clsx('flex items-center gap-2 px-2 pt-1 pb-0.5 text-[10.5px] font-medium tracking-wide uppercase', t === false ? 'text-zinc-600' : c.key === 'error' ? 'text-amber-400/80' : 'text-zinc-500')}>
                {c.label}
                {t === false && <span className="tracking-normal normal-case">· not taken</span>}
                {t === true && row && (step.kind === 'if' || step.kind === 'switch') && <span className="text-accent-300 tracking-normal normal-case">· taken</span>}
              </div>
              {c.steps.length ? (
                <div className="ml-1 border-l border-dashed border-zinc-800 pl-1">
                  <StepList steps={c.steps} prefix={prefix} rows={rows} run={run} restartable={restartable} dim={muted || t === false} />
                </div>
              ) : (
                <p className="ml-1 border-l border-dashed border-zinc-800 py-1 pl-4 text-xs text-zinc-600">No steps</p>
              )}
            </div>
          );
        })
      )}
    </li>
  );
}

const MAX_ITEMS = 25;

function Iterations({ step, path, rows, run, restartable, dim }: Omit<ListProps, 'steps' | 'prefix'> & { step: Extract<WorkflowStep, { kind: 'foreach' }>; path: string }) {
  const [showAll, setShowAll] = useState(false);
  const [openIdx, setOpenIdx] = useState<number | null>(null);
  const indices = useMemo(() => {
    const set = new Set<number>();
    const re = new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\[(\\d+)\\]/`);
    for (const p of rows.keys()) {
      const m = re.exec(p);
      if (m) set.add(Number(m[1]));
    }
    return [...set].sort((a, b) => a - b);
  }, [rows, path]);
  const out = rows.get(path)?.output as { count?: number; results?: Array<{ index: number; item: unknown; status: string; error: string | null }> } | null | undefined;
  const results = new Map((out?.results ?? []).map((r) => [r.index, r]));
  if (!indices.length) {
    return (
      <div className="mb-1 ml-2">
        <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">For each item</div>
        <div className="ml-1 border-l border-dashed border-zinc-800 pl-1">
          <StepList steps={step.steps} prefix={`${path}[0]`} rows={rows} run={run} restartable={restartable} dim />
        </div>
      </div>
    );
  }
  const shown = showAll ? indices : indices.slice(0, MAX_ITEMS);
  return (
    <div className="mb-1 ml-2">
      <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">
        For each item · {pluralize(out?.count ?? indices.length, 'item')}
      </div>
      <div className={clsx('ml-1 space-y-0.5 border-l border-dashed border-zinc-800 pl-2', dim && 'opacity-60')}>
        {shown.map((i) => {
          const r = results.get(i);
          const childStatus = (r?.status as StepStatus | undefined) ?? (step.steps.some((c) => rows.get(`${path}[${i}]/${c.id}`)?.status === 'running') ? 'running' : 'waiting');
          const isOpen = openIdx === i || (openIdx === null && r?.status === 'failed' && i === indices.find((x) => results.get(x)?.status === 'failed'));
          return (
            <div key={i}>
              <button type="button" className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-zinc-800/50" onClick={() => setOpenIdx(isOpen ? -1 : i)}>
                <StepStatusIcon status={childStatus} className="size-3.5" />
                <span className="tabular text-xs text-zinc-400">#{i + 1}</span>
                <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-zinc-300">{itemLabel(r?.item)}</code>
                {r?.error && <span className="max-w-[40%] truncate text-[11.5px] text-rose-300/80">{r.error}</span>}
                {isOpen ? <ChevronDown className="size-3.5 text-zinc-500" /> : <ChevronRight className="size-3.5 text-zinc-600" />}
              </button>
              {isOpen && (
                <div className="ml-2 border-l border-zinc-800 pl-1">
                  <StepList steps={step.steps} prefix={`${path}[${i}]`} rows={rows} run={run} restartable={restartable} />
                </div>
              )}
            </div>
          );
        })}
        {indices.length > MAX_ITEMS && !showAll && (
          <button type="button" className="cursor-pointer px-2 py-1 text-xs text-accent-300 hover:text-accent-200" onClick={() => setShowAll(true)}>
            Show all {pluralize(indices.length, 'item')}
          </button>
        )}
      </div>
    </div>
  );
}

function itemLabel(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const k = ['name', 'title', 'id', 'key'].find((x) => typeof o[x] === 'string' || typeof o[x] === 'number');
    if (k) return String(o[k]);
  }
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function Logs({ logs }: { logs: RunStepRecord['logs'] }): ReactNode {
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
      <div className="border-b border-zinc-800/80 px-3 py-1.5 text-[11px] font-medium text-zinc-500">Logs</div>
      <ol className="max-h-60 overflow-auto py-1 font-mono text-[11.5px] leading-relaxed">
        {logs.map((l, i) => (
          <li key={i} className="flex gap-3 px-3 py-0.5">
            <span className="shrink-0 text-zinc-600">{new Date(l.at).toLocaleTimeString(undefined, { hour12: false })}</span>
            <span className={clsx('min-w-0 break-words whitespace-pre-wrap', l.level === 'error' ? 'text-rose-300' : l.level === 'warn' ? 'text-amber-300' : 'text-zinc-300')}>{l.message}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
