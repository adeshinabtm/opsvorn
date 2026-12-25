import { BookOpen, ChevronRight, Play, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { stepTitle, type WorkflowDetail } from '@shared/workflows';
import { EmptyState, ErrorState, LoadingState, PageHeader, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { RUN_INVALIDATE, useRuns, useWorkflow, useWorkflows, wfApi } from './api';
import { runHref, RunStatusBadge, shortDuration, StepGlyph, TagChips, TriggerIcon, WorkflowsNav, workflowHref } from './common';
import { initialInputs, InputsForm, missingInputs } from './inputs';

export const runbookHref = (id: string) => `/workflows/runbooks/${id}`;

/** Workflows marked as runbooks: one-click, form-driven procedures for responders. */
export default function RunbooksPage() {
  useDocumentTitle('Runbooks');
  const canEdit = useCan('responder');
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 200);
  const list = useWorkflows({ runbook: true, q: dq || undefined });
  return (
    <>
      <PageHeader
        title="Workflows"
        description="Runbooks are workflows anyone on call can run from a form, with the same approvals, audit trail and run history."
        actions={
          canEdit && (
            <ButtonLink to="/workflows/templates" icon={<Plus />}>
              New runbook
            </ButtonLink>
          )
        }
      />
      <WorkflowsNav />
      <div className="mb-4 flex items-center gap-2">
        <SearchInput value={q} onChange={setQ} placeholder="Search runbooks" className="sm:w-72" />
      </div>
      <QueryState query={list}>
        {(rows) =>
          rows.length ? (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {rows.map((w) => (
                <Link
                  key={w.id}
                  to={runbookHref(w.id)}
                  className="group flex flex-col rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 transition-colors hover:border-zinc-700 hover:bg-zinc-900"
                >
                  <div className="flex items-start gap-3">
                    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-emerald-500/10 text-emerald-300 ring-1 ring-emerald-500/25 ring-inset">
                      <BookOpen className="size-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <h3 className="truncate text-sm font-semibold text-zinc-100">{w.name}</h3>
                        {!w.enabled && <Badge>off</Badge>}
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-zinc-400">{w.description || 'No description.'}</p>
                    </div>
                    <ChevronRight className="mt-1 size-4 shrink-0 text-zinc-600 group-hover:text-zinc-300" />
                  </div>
                  <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 pt-4 text-[11.5px] text-zinc-500">
                    <span>{pluralize(w.trigger.inputs?.length ?? 0, 'input')}</span>
                    <span>{pluralize(w.stepCount, 'step')}</span>
                    {w.lastRun ? (
                      <span className="inline-flex items-center gap-1.5">
                        last run <RelativeTime value={w.lastRun.createdAt} />
                        <RunStatusBadge status={w.lastRun.status} />
                      </span>
                    ) : (
                      <span>never run</span>
                    )}
                    <TagChips tags={w.tags.filter((t) => t !== 'runbook')} max={3} />
                  </div>
                </Link>
              ))}
            </div>
          ) : (
            <EmptyState
              icon={<BookOpen />}
              title={dq ? 'No runbooks match' : 'No runbooks yet'}
              description="Turn on “Show as a runbook” in a workflow's settings to list it here with a form for its inputs."
              action={
                canEdit && (
                  <ButtonLink to="/workflows/templates" icon={<Plus />}>
                    Start from a template
                  </ButtonLink>
                )
              }
            />
          )
        }
      </QueryState>
    </>
  );
}

/** A runbook's own page: what it does, its form, and its recent runs. */
export function RunbookPage() {
  const { id } = useParams();
  const wf = useWorkflow(id);
  useDocumentTitle(wf.data?.name ?? 'Runbook');
  if (wf.error instanceof ApiError && wf.error.status === 404) return <NotFound />;
  if (wf.error && !wf.data) return <ErrorState error={wf.error} onRetry={() => void wf.refetch()} />;
  if (!wf.data) return <LoadingState />;
  return <Runbook key={wf.data.id} w={wf.data} />;
}

function Runbook({ w }: { w: WorkflowDetail }) {
  const navigate = useNavigate();
  const canRun = useCan('responder');
  const fields = w.trigger.inputs ?? [];
  const [values, setValues] = useState(() => initialInputs(fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const runs = useRuns({ workflowId: w.id, limit: 8 });
  const steps = w.definition.steps;
  const start = useAction(() => wfApi.run(w.id, { inputs: values }), {
    invalidate: RUN_INVALIDATE,
    success: (r) => `Run #${r.number} started`,
    onSuccess: (r) => navigate(runHref(r.id)),
  });
  const submit = () => {
    const missing = missingInputs(fields, values);
    setErrors(missing);
    if (!Object.keys(missing).length) start.mutate();
  };

  return (
    <>
      <PageHeader
        back={{ to: '/workflows/runbooks', label: 'Runbooks' }}
        title={w.name}
        icon={<BookOpen />}
        description={w.description || undefined}
        meta={
          <>
            {!w.enabled && <Badge tone="amber">Workflow is off; manual runs still work</Badge>}
            <span className="text-xs text-zinc-500">
              v{w.version} · updated <RelativeTime value={w.updatedAt} />
            </span>
            <TagChips tags={w.tags.filter((t) => t !== 'runbook')} />
          </>
        }
        actions={
          <ButtonLink to={workflowHref(w.id)} variant="ghost">
            Open workflow
          </ButtonLink>
        }
      />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Card className="p-5">
          <h2 className="mb-4 text-sm font-semibold text-zinc-100">{fields.length ? 'Fill in and run' : 'Run this runbook'}</h2>
          {fields.length ? (
            <InputsForm size="lg" fields={fields} values={values} onChange={setValues} errors={errors} />
          ) : (
            <p className="text-[13px] text-zinc-400">This runbook takes no inputs.</p>
          )}
          <div className="mt-6 flex items-center gap-3 border-t border-zinc-800 pt-4">
            <Button variant="primary" size="lg" icon={<Play />} loading={start.isPending} disabled={!canRun} onClick={submit}>
              Run now
            </Button>
            <span className="text-xs text-zinc-500">{canRun ? 'You can follow every step live after it starts.' : 'Responders and above can run runbooks.'}</span>
          </div>
        </Card>
        <div className="space-y-4">
          <SectionCard title="What it does" icon={<TriggerIcon type={w.trigger.type} />}>
            <ol className="space-y-2">
              {steps.map((step, i) => (
                <li key={step.id} className="flex items-center gap-2.5 text-[13px] text-zinc-300">
                  <span className="tabular w-4 text-right text-xs text-zinc-600">{i + 1}</span>
                  <StepGlyph step={step} size="sm" />
                  <span className="truncate">{stepTitle(step)}</span>
                </li>
              ))}
              {!steps.length && <li className="text-xs text-zinc-500">No steps yet.</li>}
            </ol>
          </SectionCard>
          <SectionCard title="Recent runs" bodyClassName="p-0">
            {runs.data?.length ? (
              <ul className="divide-y divide-zinc-800/70">
                {runs.data.map((r) => (
                  <li key={r.id}>
                    <Link to={runHref(r.id)} className="flex items-center gap-3 px-4 py-2.5 hover:bg-zinc-800/40">
                      <span className="tabular w-8 text-xs text-zinc-500">#{r.number}</span>
                      <RunStatusBadge status={r.status} approvals={r.pendingApprovals} />
                      <span className="min-w-0 flex-1 truncate text-xs text-zinc-400">{r.startedBy ?? r.triggerLabel}</span>
                      <span className="text-[11px] text-zinc-500">
                        <RelativeTime value={r.createdAt} />
                        {r.durationMs !== null && ` · ${shortDuration(r.durationMs)}`}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-4 py-3 text-xs text-zinc-500">{runs.isLoading ? 'Loading…' : 'Not run yet.'}</p>
            )}
          </SectionCard>
        </div>
      </div>
    </>
  );
}
