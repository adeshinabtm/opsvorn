import { Inbox } from 'lucide-react';
import { EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge, Card, type BadgeTone } from '../../components/ui';
import { formatDateTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useEvents } from './api';
import { TRIGGER_META, TriggerIcon, WorkflowsNav } from './common';
import type { RunTriggerKind, WorkflowEventRecord } from '@shared/workflows';

const STATUS: Record<WorkflowEventRecord['status'], { tone: BadgeTone; label: string }> = {
  pending: { tone: 'neutral', label: 'Queued' },
  processing: { tone: 'sky', label: 'Matching' },
  done: { tone: 'emerald', label: 'Done' },
};

const kindOf = (k: string): RunTriggerKind => (k in TRIGGER_META ? (k as RunTriggerKind) : 'webhook');

/** The trigger inbox: every alert, incident, monitor and webhook event workflows were matched against. */
export default function EventsPage() {
  useDocumentTitle('Workflow trigger log');
  const events = useEvents();
  return (
    <>
      <PageHeader
        title="Workflows"
        description="Every event that could start a workflow, how many runs it started and why the others were skipped. Processed events are kept for 7 days, incident events for 90."
      />
      <WorkflowsNav />
      <QueryState query={events}>
        {(rows) =>
          rows.length ? (
            <Card>
              <Table>
                <THead>
                  <TH>Event</TH>
                  <TH>What happened</TH>
                  <TH>Status</TH>
                  <TH>Runs</TH>
                  <TH>Notes</TH>
                  <TH>When</TH>
                </THead>
                <tbody>
                  {rows.map((e) => {
                    const kind = kindOf(e.kind);
                    return (
                      <TR key={e.id}>
                        <TD>
                          <span className="inline-flex items-center gap-2 text-[13px] text-zinc-200">
                            <TriggerIcon type={kind} className="size-3.5 text-zinc-500" />
                            {TRIGGER_META[kind].label}
                            <span className="text-zinc-500">{e.event}</span>
                          </span>
                        </TD>
                        <TD className="max-w-0 min-w-64">
                          <div className="truncate text-[13px] text-zinc-300" title={e.label}>
                            {e.label}
                          </div>
                        </TD>
                        <TD>
                          <Badge tone={STATUS[e.status].tone}>{STATUS[e.status].label}</Badge>
                        </TD>
                        <TD className="tabular text-[13px]">{e.runs ? <span className="text-zinc-100">{pluralize(e.runs, 'run')}</span> : <span className="text-zinc-600">none</span>}</TD>
                        <TD className="max-w-0 min-w-48">
                          <div className="truncate text-xs text-zinc-500" title={e.notes ?? undefined}>
                            {e.notes ?? ''}
                          </div>
                        </TD>
                        <TD className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(e.createdAt, { second: '2-digit' })}>
                          <RelativeTime value={e.createdAt} />
                        </TD>
                      </TR>
                    );
                  })}
                </tbody>
              </Table>
            </Card>
          ) : (
            <EmptyState icon={<Inbox />} title="No trigger events yet" description="Alerts, incidents, monitor state changes and webhook calls appear here as they happen." />
          )
        }
      </QueryState>
    </>
  );
}
