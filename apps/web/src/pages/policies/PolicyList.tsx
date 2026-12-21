import { ArrowRight, GitBranch, Plus, Repeat } from 'lucide-react';
import { Fragment } from 'react';
import { Link } from 'react-router';
import { useCan } from '../../lib/auth';
import { useDocumentTitle, usePolicies } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { TargetChip } from './parts';

export default function PolicyList() {
  useDocumentTitle('Escalation policies');
  const isAdmin = useCan('admin');
  const policies = usePolicies();
  const list = policies.data ?? [];

  return (
    <>
      <PageHeader
        title="Escalation policies"
        description="Who gets paged, in what order, and how long to wait before escalating."
        actions={
          isAdmin && (
            <ButtonLink to="/escalation-policies/new" variant="primary" icon={<Plus />}>
              New policy
            </ButtonLink>
          )
        }
      />
      {policies.isLoading ? (
        <LoadingState />
      ) : policies.error ? (
        <ErrorState error={policies.error} onRetry={() => void policies.refetch()} />
      ) : !list.length ? (
        <Card>
          <EmptyState
            icon={<GitBranch />}
            title="No escalation policies"
            description="Policies route alerts to on-call schedules, people and channels — and escalate when nobody acknowledges."
            action={
              isAdmin && (
                <ButtonLink to="/escalation-policies/new" variant="primary" icon={<Plus />}>
                  New policy
                </ButtonLink>
              )
            }
          />
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {list.map((p) => (
            <Link
              key={p.id}
              to={`/escalation-policies/${p.id}`}
              className="group rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-medium text-zinc-100 group-hover:text-zinc-50">{p.name}</span>
                <span className="text-xs text-zinc-500">
                  {p.steps.length} step{p.steps.length === 1 ? '' : 's'}
                  {p.repeat > 0 && ` · repeats ${p.repeat}×`}
                </span>
                <div className="ml-auto flex flex-wrap gap-1">
                  {p.services.length ? (
                    p.services.map((s) => (
                      <Badge key={s.id} tone="violet">
                        {s.name}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-[11px] text-zinc-600">Not used by any service</span>
                  )}
                </div>
              </div>
              {p.description && <p className="mt-1 text-xs text-zinc-500">{p.description}</p>}
              {p.steps.length > 0 ? (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {p.steps.map((st, i) => (
                    <Fragment key={st.id}>
                      <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950/50 px-2 py-1.5">
                        <span className="tabular flex size-4 items-center justify-center rounded bg-zinc-800 text-[10px] font-semibold text-zinc-300">{i + 1}</span>
                        <div className="flex min-w-0 flex-wrap gap-1">
                          {st.targets.length ? (
                            st.targets.map((t) => <TargetChip key={`${t.type}:${t.id}`} type={t.type} name={t.name} />)
                          ) : (
                            <span className="text-[11px] text-amber-300/80">no targets</span>
                          )}
                        </div>
                      </div>
                      {(i < p.steps.length - 1 || p.repeat > 0) && (
                        <div className="flex items-center gap-1 text-[10px] text-zinc-500">
                          <span>{st.delayMinutes}m</span>
                          {i < p.steps.length - 1 ? <ArrowRight className="size-3" /> : <Repeat className="size-3" />}
                        </div>
                      )}
                    </Fragment>
                  ))}
                </div>
              ) : (
                <p className="mt-2 text-xs text-amber-300/80">No steps — alerts for services using this policy page nobody.</p>
              )}
            </Link>
          ))}
        </div>
      )}
    </>
  );
}
