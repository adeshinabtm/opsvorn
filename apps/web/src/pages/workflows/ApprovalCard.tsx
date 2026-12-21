import clsx from 'clsx';
import { Check, Clock, Stamp, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { ApprovalRecord } from '@shared/workflows';
import { RelativeTime } from '../../components/data';
import { Textarea } from '../../components/form';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { useDecide } from './api';
import { runHref } from './common';

const STATUS: Record<ApprovalRecord['status'], { tone: BadgeTone; label: string }> = {
  pending: { tone: 'amber', label: 'Waiting for a decision' },
  approved: { tone: 'emerald', label: 'Approved' },
  rejected: { tone: 'rose', label: 'Rejected' },
  expired: { tone: 'neutral', label: 'Timed out' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
};

/** A pending or decided approval, with the decision form for people allowed to decide. */
export function ApprovalCard({ a, showRun = false, className }: { a: ApprovalRecord; showRun?: boolean; className?: string }) {
  const [comment, setComment] = useState('');
  const decide = useDecide(() => setComment(''));
  const pending = a.status === 'pending';
  const s = STATUS[a.status];
  const names = a.approvers.map((p) => p.name);
  const who = names.length ? (names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`) : 'any responder';
  return (
    <div className={clsx('rounded-xl border p-4', pending ? 'border-amber-500/30 bg-amber-500/[0.04]' : 'border-zinc-800 bg-zinc-900/40', className)}>
      <div className="flex items-start gap-3">
        <span className={clsx('grid size-8 shrink-0 place-items-center rounded-lg ring-1 ring-inset', pending ? 'bg-amber-500/15 text-amber-300 ring-amber-500/30' : 'bg-zinc-800 text-zinc-400 ring-zinc-700/60')}>
          <Stamp className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-zinc-100">{a.title || 'Approval'}</h3>
            <Badge tone={s.tone}>{s.label}</Badge>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-zinc-500">
            {showRun && (
              <Link to={runHref(a.runId)} className="text-zinc-300 hover:text-zinc-50">
                {a.workflowName} · run #{a.runNumber}
              </Link>
            )}
            <span>
              requested <RelativeTime value={a.createdAt} />
            </span>
            {pending && <span>for {who}</span>}
            {pending && a.expiresAt && (
              <span className="inline-flex items-center gap-1" title={formatDateTime(a.expiresAt)}>
                <Clock className="size-3" />
                {a.onTimeout === 'approve' ? 'approves itself' : 'rejects itself'} <RelativeTime value={a.expiresAt} />
              </span>
            )}
          </div>
          {a.message && <p className="mt-3 text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-300">{a.message}</p>}

          {pending && a.canDecide && (
            <div className="mt-4 space-y-2">
              <Textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Comment (optional, recorded on the run)" />
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="success"
                  icon={<Check />}
                  loading={decide.isPending && decide.variables?.decision === 'approve'}
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: a.id, decision: 'approve', comment })}
                >
                  Approve
                </Button>
                <Button
                  variant="danger"
                  icon={<X />}
                  loading={decide.isPending && decide.variables?.decision === 'reject'}
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: a.id, decision: 'reject', comment })}
                >
                  Reject
                </Button>
              </div>
            </div>
          )}
          {pending && !a.canDecide && <p className="mt-3 text-xs text-zinc-500">{names.length ? `Only ${who} (or an admin) can decide.` : 'Only responders can decide.'}</p>}
          {!pending && (a.decidedBy || a.comment) && (
            <div className="mt-3 border-l-2 border-zinc-700 pl-3 text-xs text-zinc-400">
              {a.decidedBy && (
                <div>
                  {a.status === 'approved' ? 'Approved' : a.status === 'rejected' ? 'Rejected' : 'Closed'} by <span className="text-zinc-200">{a.decidedBy}</span>
                  {a.decidedAt && (
                    <>
                      {' '}
                      <RelativeTime value={a.decidedAt} />
                    </>
                  )}
                </div>
              )}
              {a.comment && <div className="mt-1 whitespace-pre-wrap text-zinc-300">“{a.comment}”</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
