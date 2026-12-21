import { Inbox } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { RUN_STATUSES, type RunSummary, type RunTriggerKind } from '@shared/workflows';
import { EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Select } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useRuns, useWorkflows, wfApi } from './api';
import { runHref, RunStatusBadge, runStatusLabel, shortDuration, TRIGGER_META, TriggerIcon, WorkflowsNav, workflowHref } from './common';

const PAGE = 50;

export default function RunsPage() {
  useDocumentTitle('Workflow runs');
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const trigger = params.get('trigger') ?? '';
  const workflowId = params.get('workflow') ?? '';
  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const runs = useRuns({ status: status || undefined, trigger: trigger || undefined, workflowId: workflowId || undefined, limit: PAGE });
  const workflows = useWorkflows();
  // Older pages are fetched on demand and appended below the live first page.
  const [older, setOlder] = useState<{ key: string; rows: RunSummary[]; done: boolean }>({ key: '', rows: [], done: false });
  const [loading, setLoading] = useState(false);
  const key = `${status}|${trigger}|${workflowId}`;
  const extra = older.key === key ? older : { key, rows: [], done: false };
  const rows = useMemo(() => {
    const first = runs.data ?? [];
    const seen = new Set(first.map((r) => r.id));
    return [...first, ...extra.rows.filter((r) => !seen.has(r.id))];
  }, [runs.data, extra.rows]);
  const canLoadMore = (runs.data?.length ?? 0) >= PAGE && !extra.done;
  const loadMore = async () => {
    const last = rows[rows.length - 1];
    if (!last) return;
    setLoading(true);
    try {
      const page = await wfApi.runs({ status: status || undefined, trigger: trigger || undefined, workflowId: workflowId || undefined, limit: PAGE, before: last.number });
      setOlder({ key, rows: [...extra.rows, ...page], done: page.length < PAGE });
    } finally {
      setLoading(false);
    }
  };
  const filtered = Boolean(status || trigger || workflowId);

  return (
    <>
      <PageHeader title="Workflows" description="Every run across every workflow, newest first." />
      <WorkflowsNav />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select
          className="w-56"
          value={workflowId}
          onChange={(e) => set('workflow', e.target.value)}
          options={[{ value: '', label: 'All workflows' }, ...(workflows.data ?? []).map((w) => ({ value: w.id, label: w.name }))]}
        />
        <Select className="w-44" value={status} onChange={(e) => set('status', e.target.value)} options={[{ value: '', label: 'Any status' }, ...RUN_STATUSES.map((s) => ({ value: s, label: runStatusLabel(s) }))]} />
        <Select
          className="w-44"
          value={trigger}
          onChange={(e) => set('trigger', e.target.value)}
          options={[{ value: '', label: 'Any trigger' }, ...(Object.keys(TRIGGER_META) as RunTriggerKind[]).map((t) => ({ value: t, label: TRIGGER_META[t].label }))]}
        />
        {filtered && (
          <Button variant="ghost" size="sm" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
            Clear filters
          </Button>
        )}
      </div>
      <QueryState query={runs}>
        {() =>
          rows.length ? (
            <>
              <RunsTable runs={rows} />
              {canLoadMore && (
                <div className="mt-4 flex justify-center">
                  <Button loading={loading} onClick={() => void loadMore()}>
                    Load older runs
                  </Button>
                </div>
              )}
            </>
          ) : (
            <EmptyState
              icon={<Inbox />}
              title={filtered ? 'No runs match these filters' : 'No runs yet'}
              description={filtered ? 'Try another status or trigger.' : 'Runs appear here when a workflow is triggered by an alert, an incident, a schedule, a webhook or by hand.'}
            />
          )
        }
      </QueryState>
    </>
  );
}

/** A table of runs; shared by the runs page and the workflow page. */
export function RunsTable({ runs, showWorkflow = true }: { runs: RunSummary[]; showWorkflow?: boolean }) {
  const navigate = useNavigate();
  return (
    <Card>
    <Table>
      <THead>
        <TH className="w-20">Run</TH>
        {showWorkflow && <TH>Workflow</TH>}
        <TH>Status</TH>
        <TH>Trigger</TH>
        <TH>Started</TH>
        <TH className="text-right">Duration</TH>
      </THead>
      <tbody>
        {runs.map((r) => (
          <TR key={r.id} onClick={() => navigate(runHref(r.id))}>
            <TD>
              <Link to={runHref(r.id)} className="tabular font-medium text-zinc-200 hover:text-zinc-50" onClick={(e) => e.stopPropagation()}>
                #{r.number}
              </Link>
              <div className="text-[11px] text-zinc-600">v{r.version}</div>
            </TD>
            {showWorkflow && (
              <TD>
                <Link to={workflowHref(r.workflowId)} className="font-medium text-zinc-200 hover:text-zinc-50" onClick={(e) => e.stopPropagation()}>
                  {r.workflowName}
                </Link>
                {r.error && r.status === 'failed' && <div className="max-w-md truncate text-xs text-rose-300/80">{r.error}</div>}
              </TD>
            )}
            <TD>
              <RunStatusBadge status={r.status} approvals={r.pendingApprovals} />
              {!showWorkflow && r.error && r.status === 'failed' && <div className="mt-1 max-w-xs truncate text-xs text-rose-300/80">{r.error}</div>}
            </TD>
            <TD>
              <div className="flex max-w-sm items-center gap-2 text-[13px] text-zinc-300">
                <TriggerIcon type={r.triggerKind} className="size-3.5 shrink-0 text-zinc-500" />
                <span className="truncate" title={r.triggerLabel}>
                  {r.triggerLabel}
                </span>
              </div>
              {r.startedBy && !r.triggerLabel.includes(r.startedBy) && <div className="pl-5.5 text-[11px] text-zinc-600">by {r.startedBy}</div>}
            </TD>
            <TD className="whitespace-nowrap">
              <RelativeTime value={r.createdAt} className="text-[13px] text-zinc-300" />
              <div className="text-[11px] text-zinc-600">{formatDateTime(r.createdAt)}</div>
            </TD>
            <TD className="tabular text-right text-[13px] text-zinc-300">{r.durationMs !== null ? shortDuration(r.durationMs) : r.status === 'queued' ? '—' : r.status === 'waiting' ? 'waiting' : 'running'}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
    </Card>
  );
}
