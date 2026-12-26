import clsx from 'clsx';
import { ArrowRight, BadgeCheck, Ban, Workflow } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { GATE_KIND_INFO, GATE_STAGE_LABEL, type GateRuleResult, type GateRun } from '@shared/quality';
import { DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatDuration, formatTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { qualityApi, useGateRun } from './api';
import { outcomeLook, OutcomeBadge, RunStatusBadge, sourceLabel, subjectTitle } from './common';

export default function RunPage() {
  const { id = '' } = useParams();
  const run = useGateRun(id);
  useDocumentTitle(run.data ? `${subjectTitle(run.data)}: quality gate` : 'Quality gate');
  return <QueryState query={run}>{(r) => <RunView run={r} />}</QueryState>;
}

function RunView({ run }: { run: GateRun }) {
  const canAct = useCan('responder');
  const cancel = useAction(() => qualityApi.cancelRun(run.id), { invalidate: [['quality']], success: 'Check cancelled' });
  const running = run.status === 'running';
  const seconds = run.finishedAt ? (new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()) / 1000 : null;
  const mono = (v: string | null) => v && <span className="font-mono text-xs break-all">{v}</span>;

  return (
    <>
      <PageHeader
        back={{ to: '/quality', label: 'Quality gates' }}
        icon={<BadgeCheck />}
        title={subjectTitle(run)}
        meta={
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            <RunStatusBadge run={run} />
            <span>{GATE_STAGE_LABEL[run.stage]}</span>
            <RelativeTime value={run.startedAt} />
            {running && run.watchUntil && <span>watching until {formatTime(run.watchUntil)}</span>}
          </div>
        }
        actions={
          canAct &&
          running && (
            <Button
              size="sm"
              icon={<Ban />}
              loading={cancel.isPending}
              onClick={async () => {
                if (await confirmDialog({ title: 'Cancel this check?', message: 'A CI job that waits for it fails. The rules stay as they are.', confirmLabel: 'Cancel the check', danger: true })) cancel.mutate(undefined);
              }}
            >
              Cancel check
            </Button>
          )
        }
      />
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard title="Rules" description={run.summary || undefined} bodyClassName="p-0">
            {run.results.length ? (
              <ul className="divide-y divide-zinc-800/60">
                {run.results.map((r) => (
                  <ResultRow run={run} key={r.ruleId} result={r} />
                ))}
              </ul>
            ) : (
              <EmptyState compact icon={<BadgeCheck />} title="No rule applies" description="No rule covers this commit or service, so there was nothing to check." />
            )}
          </SectionCard>
          {run.workflowRuns.length > 0 && (
            <SectionCard icon={<Workflow />} title="Started by the failure" bodyClassName="p-0">
              <ul className="divide-y divide-zinc-800/60">
                {run.workflowRuns.map((w) => (
                  <li key={w.workflowId}>
                    <Link
                      to={w.runId ? `/workflows/runs/${w.runId}` : `/workflows/${w.workflowId}`}
                      className="focus-ring flex items-center gap-2 px-4 py-2.5 text-[13px] text-zinc-200 transition-colors hover:bg-zinc-800/25"
                    >
                      <span className="min-w-0 flex-1 truncate">{w.name}</span>
                      {!w.runId && <Badge tone="amber">Turned off, not started</Badge>}
                      <ArrowRight className="size-4 shrink-0 text-zinc-600" />
                    </Link>
                  </li>
                ))}
              </ul>
            </SectionCard>
          )}
        </div>
        <SectionCard title="Details">
          <DescriptionList
            items={[
              run.repo ? ['Repository', run.repo] : null,
              run.sha ? ['Commit', mono(run.sha.slice(0, 12))] : null,
              run.branch ? ['Branch', mono(run.branch)] : null,
              run.pr ? ['Pull request', `#${run.pr}`] : null,
              run.base ? ['Compared with', mono(run.base.slice(0, 12))] : null,
              run.service ? ['Service', <Link key="s" to={`/apm/services/${encodeURIComponent(run.service)}${run.env ? `?env=${encodeURIComponent(run.env)}` : ''}`} className="text-accent-300 hover:underline">{run.service}</Link>] : null,
              run.env ? ['Environment', run.env] : null,
              run.version ? ['Version', mono(run.version)] : null,
              ['Started', formatDateTime(run.startedAt)],
              run.finishedAt ? ['Took', formatDuration(Math.max(1, Math.round(seconds!)))] : null,
              ['Source', sourceLabel(run.source)],
            ]}
          />
        </SectionCard>
      </div>
    </>
  );
}

function ResultRow({ run, result: r }: { run: GateRun; result: GateRuleResult }) {
  const o = outcomeLook(r.outcome, run);
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <span className={clsx('mt-0.5 shrink-0 [&_svg]:size-4', o.color)}>{o.icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 text-[13px] font-medium break-words text-zinc-100">{r.name}</span>
          <span className="text-[11px] text-zinc-500">{GATE_KIND_INFO[r.kind].label}</span>
          {!r.blocking && r.outcome !== 'warning' && <Badge tone="neutral">Only warns</Badge>}
        </div>
        <p className="mt-0.5 text-xs text-zinc-400">{r.summary}</p>
        {r.items.length > 0 && (
          <ul className="mt-2 flex flex-col gap-1">
            {r.items.map((item, i) => (
              <li key={i} className="rounded-md bg-zinc-950/50 px-2 py-1 font-mono text-[11px] break-words text-zinc-300 ring-1 ring-zinc-800/80 ring-inset">
                {item}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        <OutcomeBadge outcome={r.outcome} run={run} />
        {r.link && (
          <Link to={r.link} className="focus-ring inline-flex items-center gap-1 rounded text-xs text-accent-300 hover:underline">
            Open <ArrowRight className="size-3" />
          </Link>
        )}
      </div>
    </li>
  );
}
