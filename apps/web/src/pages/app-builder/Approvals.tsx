import type { AppApprovalInfo, AppApprovalStatus } from '@shared/appbuilder';
import { Check, ChevronDown, ChevronRight, Hourglass, ShieldCheck, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { CodeBlock, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Tabs } from '../../components/data';
import { Textarea } from '../../components/form';
import { Button, Card } from '../../components/ui';
import { useUser } from '../../lib/auth';
import { relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useAppApproval, useAppApprovals, useCancelApproval, useDecide } from './api';
import { AppBuilderNav, appHref, ApprovalBadge, shortJson } from './common';

type View = 'mine' | 'pending' | 'history';

const QUERY: Record<View, { status?: AppApprovalStatus; decidable?: boolean }> = {
  mine: { status: 'pending', decidable: true },
  pending: { status: 'pending' },
  history: {},
};

export default function ApprovalsPage() {
  useDocumentTitle('App approvals');
  const [view, setView] = useState<View>('mine');
  const [params, setParams] = useSearchParams();
  // Approval notifications link here with ?id=, so the request they are about is shown first.
  const linkedId = params.get('id');
  const linked = useAppApproval(linkedId);
  const list = useAppApprovals(QUERY[view]);
  const mine = useAppApprovals(QUERY.mine);
  const pending = useAppApprovals(QUERY.pending);
  const items = view === 'history' ? (list.data ?? []).filter((a) => a.status !== 'pending') : (list.data ?? []);
  return (
    <>
      <PageHeader
        title="Approvals"
        description="App actions that need a second person: approve to run them exactly as requested, or reject with a reason. Requests expire if nobody decides."
        back={{ to: '/app-builder', label: 'Apps' }}
      />
      <AppBuilderNav />
      {linkedId && (
        <section className="mb-5" aria-label="Linked request">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Linked request</h2>
            <button type="button" className="text-xs text-zinc-400 hover:text-zinc-200" onClick={() => setParams({}, { replace: true })}>
              Show all requests
            </button>
          </div>
          {linked.isLoading ? (
            <LoadingState />
          ) : linked.error ? (
            <ErrorState error={linked.error} onRetry={() => void linked.refetch()} />
          ) : linked.data ? (
            <ApprovalCard approval={linked.data} highlight />
          ) : null}
        </section>
      )}
      <Tabs<View>
        className="mb-4"
        value={view}
        onChange={setView}
        tabs={[
          { value: 'mine', label: 'Waiting for me', count: mine.data?.length ?? null },
          { value: 'pending', label: 'All pending', count: pending.data?.length ?? null },
          { value: 'history', label: 'History' },
        ]}
      />
      {list.isLoading ? (
        <LoadingState />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : !items.length ? (
        <Card>
          <EmptyState
            icon={view === 'history' ? <Hourglass /> : <ShieldCheck />}
            title={view === 'mine' ? 'Nothing waiting for you' : view === 'pending' ? 'No pending requests' : 'No decisions yet'}
            description={view === 'history' ? 'Approved, rejected, expired and cancelled requests show up here.' : 'When an app action needs approval, the request appears here and approvers are notified.'}
          />
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {items
            .filter((a) => a.id !== linked.data?.id)
            .map((a) => (
              <ApprovalCard key={a.id} approval={a} />
            ))}
        </div>
      )}
    </>
  );
}

function ApprovalCard({ approval: a, highlight = false }: { approval: AppApprovalInfo; highlight?: boolean }) {
  const user = useUser();
  const decide = useDecide();
  const cancel = useCancelApproval();
  const [comment, setComment] = useState('');
  const [open, setOpen] = useState(a.status === 'pending');
  const alert = a.context?.alert as { id?: number; summary?: string } | null | undefined;
  const incident = a.context?.incident as { id?: string; number?: number; title?: string } | null | undefined;
  return (
    <Card className={highlight ? 'p-4 ring-1 ring-accent-500/50' : 'p-4'}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <ApprovalBadge status={a.status} />
            <span className="text-sm font-semibold text-zinc-100">{a.providerLabel}</span>
            <span className="text-xs text-zinc-500">
              in{' '}
              <Link to={appHref(a.appId)} className="text-zinc-300 hover:text-zinc-100">
                {a.appName}
              </Link>{' '}
              · <span className="font-mono">{a.queryName}</span> · v{a.version || 'draft'}
            </span>
          </div>
          <p className="mt-1 text-xs text-zinc-400">
            Requested by <span className="text-zinc-200">{a.requestedBy.name}</span> <RelativeTime value={a.createdAt} />
            {a.status === 'pending' && <> · expires {relativeTime(a.expiresAt)}</>}
            {a.minRole && <> · needs {a.minRole} or above</>}
          </p>
          {a.message && <p className="mt-2 text-sm text-zinc-200">{a.message}</p>}
          {a.reason && (
            <p className="mt-1 text-xs text-zinc-400">
              Reason: <span className="text-zinc-200">{a.reason}</span>
            </p>
          )}
          {(alert || incident) && (
            <p className="mt-1 text-xs text-zinc-400">
              For{' '}
              {alert && (
                <Link className="text-zinc-200 hover:underline" to={`/alerts/${alert.id}`}>
                  alert #{alert.id} {alert.summary}
                </Link>
              )}
              {incident && (
                <Link className="text-zinc-200 hover:underline" to={`/incidents/${incident.id}`}>
                  incident #{incident.number} {incident.title}
                </Link>
              )}
            </p>
          )}
        </div>
        {a.status === 'pending' && a.requestedBy.id === user.id && (
          <Button size="sm" variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate(a.id)}>
            Cancel request
          </Button>
        )}
      </div>
      <button type="button" className="mt-3 flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-200" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        Exactly what will run
      </button>
      {open && <CodeBlock className="mt-2 [&_pre]:max-h-72 [&_pre]:overflow-y-auto" code={shortJson(a.inputs)} />}
      {a.decidedBy && (
        <p className="mt-3 text-xs text-zinc-400">
          {a.status === 'rejected' ? 'Rejected' : a.status === 'cancelled' ? 'Cancelled' : 'Approved'} by <span className="text-zinc-200">{a.decidedBy.name}</span>{' '}
          <RelativeTime value={a.decidedAt} />
          {a.comment && <>: “{a.comment}”</>}
        </p>
      )}
      {a.error && <p className="mt-2 rounded-md bg-rose-500/10 px-2 py-1 text-xs text-rose-200">{a.error}</p>}
      {a.status === 'approved' && a.result !== null && a.result !== undefined && <CodeBlock className="mt-2 [&_pre]:max-h-48 [&_pre]:overflow-y-auto" code={shortJson(a.result, 2000)} />}
      {a.status === 'pending' && a.canDecide && (
        <div className="mt-3 flex flex-col gap-2 border-t border-zinc-800 pt-3 sm:flex-row sm:items-end">
          <Textarea rows={1} className="flex-1" placeholder="Comment (optional, shown to the requester)" value={comment} onChange={(e) => setComment(e.target.value)} maxLength={2000} />
          <div className="flex gap-2">
            <Button variant="danger" icon={<X />} loading={decide.isPending && decide.variables?.decision === 'reject'} onClick={() => decide.mutate({ id: a.id, decision: 'reject', comment })}>
              Reject
            </Button>
            <Button variant="success" icon={<Check />} loading={decide.isPending && decide.variables?.decision === 'approve'} onClick={() => decide.mutate({ id: a.id, decision: 'approve', comment })}>
              Approve and run
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
