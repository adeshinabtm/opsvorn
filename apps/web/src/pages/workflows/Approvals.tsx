import { CheckCheck, Stamp } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, PageHeader, QueryState } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { useDocumentTitle } from '../../lib/hooks';
import { useApprovals } from './api';
import { ApprovalCard } from './ApprovalCard';
import { WorkflowsNav } from './common';

export default function ApprovalsPage() {
  useDocumentTitle('Workflow approvals');
  const [tab, setTab] = useState<'pending' | 'decided'>('pending');
  const pending = useApprovals('pending');
  const decided = useApprovals('decided');
  const q = tab === 'pending' ? pending : decided;
  return (
    <>
      <PageHeader
        title="Workflows"
        description="Steps that wait for a person before a workflow continues. Listed approvers (or any responder when none are listed) decide here or on the run page."
      />
      <WorkflowsNav />
      <div className="mb-4">
        <SegmentedControl
          value={tab}
          onChange={setTab}
          options={[
            { value: 'pending', label: 'Waiting', count: pending.data?.length },
            { value: 'decided', label: 'Decided' },
          ]}
        />
      </div>
      <QueryState query={q}>
        {(rows) =>
          rows.length ? (
            <div className="grid gap-3 xl:grid-cols-2">
              {rows.map((a) => (
                <ApprovalCard key={a.id} a={a} showRun />
              ))}
            </div>
          ) : (
            <EmptyState
              icon={tab === 'pending' ? <CheckCheck /> : <Stamp />}
              title={tab === 'pending' ? 'Nothing is waiting for approval' : 'No decisions yet'}
              description={
                tab === 'pending'
                  ? 'When a workflow reaches an approval step, it pauses here until an approver decides or the step times out.'
                  : 'Approved, rejected and timed-out requests are listed here.'
              }
            />
          )
        }
      </QueryState>
    </>
  );
}
