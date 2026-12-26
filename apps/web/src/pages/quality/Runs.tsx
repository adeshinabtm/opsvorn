import clsx from 'clsx';
import { ArrowRight, BadgeCheck, CheckCircle2, ListChecks, XCircle } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { GATE_STAGES, type GateOutcome, type GateRun, type GateRunStatus, type GateStage } from '@shared/quality';
import { EmptyState, QueryState, RelativeTime, Stat } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Button, ButtonLink, Card } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { OVERVIEW_DAYS, RUN_MAX, RUN_PAGE, useGateRuns, useQualityOverview } from './api';
import { outcomeLook, RunStatusBadge, subjectParts, subjectTitle } from './common';

const STATUSES: GateRunStatus[] = ['failed', 'passed', 'running'];

export default function Runs() {
  useDocumentTitle('Quality gates');
  const [params, setParams] = useSearchParams();
  const stage = GATE_STAGES.find((s) => s === params.get('stage'));
  const status = STATUSES.find((s) => s === params.get('status'));
  const [limit, setLimit] = useState(RUN_PAGE);
  const overview = useQualityOverview();
  const runs = useGateRuns({ stage, status }, limit);
  const choose = (next: { stage?: GateStage; status?: GateRunStatus }) => {
    setLimit(RUN_PAGE);
    setParams(Object.fromEntries(Object.entries(next).filter(([, v]) => v)) as Record<string, string>, { replace: true });
  };
  const o = overview.data;
  const ended = o ? o.passed + o.failed : 0;

  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Checks" value={o?.runs ?? '—'} sub={o ? `last ${o.days} days${o.running ? `, ${o.running} running` : ''}` : `last ${OVERVIEW_DAYS} days`} icon={<BadgeCheck />} />
        <Stat label="Passed" value={o && ended ? `${Math.floor((100 * o.passed) / ended)}%` : '—'} sub={o ? `${o.passed} of ${pluralize(ended, 'finished check')}` : ' '} icon={<CheckCircle2 />} />
        <Stat label="Stopped" value={o?.failed ?? '—'} sub="checks that failed" icon={<XCircle />} tone={o?.failed ? 'rose' : 'neutral'} />
        <Stat label="Rules" value={o?.rules ?? '—'} sub={o ? `${pluralize(o.repos, 'repository', 'repositories')} with coverage` : ' '} icon={<ListChecks />} to="/quality/rules" />
      </div>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <SegmentedControl
            size="sm"
            value={stage ?? 'all'}
            onChange={(v) => choose({ stage: v === 'all' ? undefined : (v as GateStage), status })}
            options={[
              { value: 'all', label: 'All checks' },
              { value: 'build', label: 'Commits' },
              { value: 'deployment', label: 'Deployments' },
            ]}
          />
          <SegmentedControl
            size="sm"
            value={status ?? 'any'}
            onChange={(v) => choose({ stage, status: v === 'any' ? undefined : (v as GateRunStatus) })}
            options={[
              { value: 'any', label: 'Any result' },
              { value: 'failed', label: 'Failed' },
              { value: 'passed', label: 'Passed' },
              { value: 'running', label: 'Running' },
            ]}
          />
        </div>
        <QueryState query={runs}>
          {(items) =>
            items.length ? (
              <>
                <ul className="flex flex-col gap-2">
                  {items.map((r) => (
                    <RunRow key={r.id} run={r} />
                  ))}
                </ul>
                {items.length >= limit && limit < RUN_MAX && (
                  <Button size="sm" variant="secondary" className="self-center" loading={runs.isFetching} onClick={() => setLimit((n) => Math.min(RUN_MAX, n * 2))}>
                    Show more
                  </Button>
                )}
              </>
            ) : (
              <Card>
                {stage || status ? (
                  <EmptyState compact icon={<BadgeCheck />} title="No check matches" description="Choose another result or stage." />
                ) : (
                  <EmptyState
                    icon={<BadgeCheck />}
                    title="No checks yet"
                    description="Add a rule, then let your CI job ask whether the commit may ship. Deployments that Opsvorn hears about are watched by themselves."
                    action={
                      <div className="flex flex-wrap justify-center gap-2">
                        <ButtonLink to="/quality/rules" variant="primary" size="sm">
                          {o?.rules ? 'See the rules' : 'Add a rule'}
                        </ButtonLink>
                        <ButtonLink to="/quality/setup" size="sm" icon={<ArrowRight />}>
                          Set up CI
                        </ButtonLink>
                      </div>
                    }
                  />
                )}
              </Card>
            )
          }
        </QueryState>
      </section>
    </div>
  );
}

const ORDER: GateOutcome[] = ['failed', 'warning', 'passed', 'waiting', 'no_data'];

function RunRow({ run }: { run: GateRun }) {
  const results = [...run.results].sort((a, b) => ORDER.indexOf(a.outcome) - ORDER.indexOf(b.outcome));
  const parts = subjectParts(run);
  return (
    <li>
      <Link
        to={`/quality/runs/${run.id}`}
        className="focus-ring flex flex-col gap-2 rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-4 py-3 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
      >
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <RunStatusBadge run={run} />
          <span className="min-w-0 truncate text-[13px] font-medium text-zinc-100">{subjectTitle(run)}</span>
          {parts.map((p) => (
            <span key={p} className="max-w-56 truncate font-mono text-[11px] text-zinc-500">
              {p}
            </span>
          ))}
          <RelativeTime value={run.startedAt} className="ml-auto shrink-0 text-xs text-zinc-500" />
        </div>
        {run.summary && <p className="text-xs text-zinc-400">{run.summary}</p>}
        {results.length > 0 && (
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {results.map((r) => (
              <span key={r.ruleId} className="inline-flex max-w-full min-w-0 items-center gap-1 text-[11px] text-zinc-500" title={`${outcomeLook(r.outcome, run).label}: ${r.summary}`}>
                <span className={clsx('shrink-0 [&_svg]:size-3', outcomeLook(r.outcome, run).color)}>{outcomeLook(r.outcome, run).icon}</span>
                <span className="truncate">{r.name}</span>
              </span>
            ))}
          </div>
        )}
      </Link>
    </li>
  );
}
