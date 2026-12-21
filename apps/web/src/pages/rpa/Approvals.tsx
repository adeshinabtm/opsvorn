import { useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Check, Clock, Inbox, X } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { RpaApproval } from '@shared/rpa';
import { CodeBlock, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatDateTime, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { rpaApi, useRpaApprovals, useRpaBots, type ApprovalFilter } from './api';
import { KeyValues, RpaNav, Screenshot, ValueText } from './parts';

const STATUS_META: Record<RpaApproval['status'], { label: string; tone: 'amber' | 'emerald' | 'rose' | 'slate' }> = {
  pending: { label: 'Waiting', tone: 'amber' },
  approved: { label: 'Approved', tone: 'emerald' },
  rejected: { label: 'Rejected', tone: 'rose' },
  expired: { label: 'Expired', tone: 'slate' },
};

export function ApprovalStatusBadge({ status }: { status: RpaApproval['status'] }) {
  const m = STATUS_META[status];
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** A list of flat records (the usual "rows to review") as table columns and rows. */
function tableOf(data: unknown): { columns: Array<{ key: string; numeric: boolean }>; rows: Array<Record<string, unknown>> } | null {
  if (!Array.isArray(data) || !data.length || data.length > 200) return null;
  if (!data.every((r) => isRecord(r) && Object.values(r).every(isScalar))) return null;
  const rows = data as Array<Record<string, unknown>>;
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  if (!keys.length || keys.length > 12) return null;
  const columns = keys.map((key) => ({ key, numeric: rows.every((r) => r[key] === null || r[key] === undefined || typeof r[key] === 'number') }));
  // Stored data loses its key order, so lead with the text columns (what each row is) and end with the numbers.
  columns.sort((a, b) => Number(a.numeric) - Number(b.numeric));
  return { columns, rows };
}

function DataTable({ table }: { table: NonNullable<ReturnType<typeof tableOf>> }) {
  return (
    <div className="max-h-80 overflow-auto rounded-lg border border-zinc-800">
      <Table>
        <THead>
          {table.columns.map((c) => (
            <TH key={c.key} className={c.numeric ? 'text-right' : undefined}>
              {c.key}
            </TH>
          ))}
        </THead>
        <tbody>
          {table.rows.map((r, i) => (
            <TR key={i}>
              {table.columns.map((c) => (
                <TD key={c.key} className={c.numeric ? 'text-right' : undefined}>
                  <ValueText value={r[c.key]} />
                </TD>
              ))}
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

/** What the bot asks a person to check, with Approve and Reject while it waits. */
export function ApprovalCard({ approval, showBot = true, className, onDecided }: { approval: RpaApproval; showBot?: boolean; className?: string; onDecided?: (a: RpaApproval) => void }) {
  const qc = useQueryClient();
  const canDecide = useCan('responder');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const pending = approval.status === 'pending';
  const table = isRecord(approval.data) ? null : tableOf(approval.data);

  const decide = async (approved: boolean) => {
    setBusy(approved ? 'approve' : 'reject');
    try {
      const updated = await rpaApi.decide(approval.id, approved, comment.trim() || undefined);
      qc.setQueryData(['rpa', 'approval', approval.id], updated);
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success(approved ? 'Approved: the run continues' : 'Rejected', { description: approved ? undefined : 'The bot takes its rejection path, or the run fails.' });
      onDecided?.(updated);
    } catch (err) {
      toast.error('Could not record the decision', { description: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className={clsx('overflow-hidden', pending && 'border-amber-500/30', className)}>
      <div className={clsx('flex flex-wrap items-start gap-3 border-b px-4 py-3', pending ? 'border-amber-500/20 bg-amber-500/[0.05]' : 'border-zinc-800/70')}>
        <span className={clsx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ring-1', pending ? 'bg-amber-500/15 text-amber-300 ring-amber-500/30' : 'bg-zinc-800/60 text-zinc-400 ring-zinc-700')}>
          <Inbox className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-zinc-50">{approval.title}</h3>
            <ApprovalStatusBadge status={approval.status} />
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">
            {showBot && (
              <>
                <Link to={`/rpa/bots/${approval.botId}`} className="text-zinc-300 hover:text-accent-200">
                  {approval.botName}
                </Link>{' '}
                ·{' '}
              </>
            )}
            <Link to={`/rpa/runs/${approval.runId}`} className="text-zinc-300 hover:text-accent-200">
              run #{approval.runNumber}
            </Link>{' '}
            · asked <span title={formatDateTime(approval.requestedAt)}>{relativeTime(approval.requestedAt)}</span>
            {pending && approval.expiresAt && (
              <span className="text-amber-200/80">
                {' '}
                · <Clock className="inline size-3 -translate-y-px" /> {approval.onTimeout === 'fail' ? 'the run fails' : 'auto-rejects'} {relativeTime(approval.expiresAt)} if nobody answers
              </span>
            )}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-4 px-4 py-4">
        {approval.message && <p className="text-sm leading-relaxed whitespace-pre-wrap text-zinc-200">{approval.message}</p>}
        {approval.data !== null && approval.data !== undefined && (
          <div>
            <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Details</div>
            {isRecord(approval.data) ? (
              <KeyValues values={approval.data} empty="No details" />
            ) : table ? (
              <DataTable table={table} />
            ) : (
              <CodeBlock code={JSON.stringify(approval.data, null, 2)} />
            )}
          </div>
        )}
        {approval.screenshot && <Screenshot name={approval.screenshot} alt={`${approval.title}: the page when the bot asked`} className="h-56 w-full max-w-xl" />}

        {pending && canDecide && (
          <div className="flex flex-col gap-2 border-t border-zinc-800/70 pt-4">
            <Textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={2} maxLength={2000} placeholder="Comment (optional, kept with the run)" />
            <div className="flex justify-end gap-2">
              <Button variant="danger" icon={<X />} loading={busy === 'reject'} disabled={busy !== null} onClick={() => void decide(false)}>
                Reject
              </Button>
              <Button variant="success" icon={<Check />} loading={busy === 'approve'} disabled={busy !== null} onClick={() => void decide(true)}>
                Approve
              </Button>
            </div>
          </div>
        )}
        {pending && !canDecide && <p className="text-xs text-zinc-500">Responders and admins can approve or reject.</p>}

        {!pending && (
          <div className="rounded-lg bg-zinc-900/70 px-3 py-2 text-xs text-zinc-400 ring-1 ring-zinc-800">
            {approval.status === 'expired' ? (
              <>Nobody answered in time{approval.decidedAt ? ` (${relativeTime(approval.decidedAt)})` : ''}.</>
            ) : (
              <>
                {approval.status === 'approved' ? 'Approved' : 'Rejected'} by <span className="text-zinc-200">{approval.decidedByName ?? 'someone'}</span>
                {approval.decidedAt && <> {relativeTime(approval.decidedAt)}</>}.
              </>
            )}
            {approval.comment && <p className="mt-1 whitespace-pre-wrap text-zinc-300">“{approval.comment}”</p>}
          </div>
        )}
      </div>
    </Card>
  );
}

const FILTERS: Array<{ value: ApprovalFilter; label: string }> = [
  { value: 'pending', label: 'Waiting' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'expired', label: 'Expired' },
  { value: 'all', label: 'All' },
];

export default function Approvals() {
  useDocumentTitle('Approvals · RPA');
  const [params, setParams] = useSearchParams();
  const status = (FILTERS.find((f) => f.value === params.get('status'))?.value ?? 'pending') as ApprovalFilter;
  const botId = params.get('botId') ?? undefined;
  const openId = params.get('id');
  const approvals = useRpaApprovals(status, botId);
  const bots = useRpaBots();
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  return (
    <div>
      <PageHeader icon={<Inbox />} title="Approvals" description="Bots pause here for a person to confirm a payment, a change or anything else that needs a human decision." />
      <RpaNav />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SegmentedControl<ApprovalFilter> size="sm" value={status} onChange={(v) => setParam('status', v === 'pending' ? null : v)} options={FILTERS} />
        <Select
          inputSize="sm"
          className="w-56"
          value={botId ?? ''}
          onChange={(e) => setParam('botId', e.target.value || null)}
          options={[{ value: '', label: 'All bots' }, ...(bots.data ?? []).map((b) => ({ value: b.id, label: b.name }))]}
        />
      </div>
      <QueryState query={approvals}>
        {(list) =>
          list.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Inbox />}
                title={status === 'pending' ? 'Nothing is waiting for you' : 'No approvals'}
                description={status === 'pending' ? 'Bots with an "Ask for approval" step pause here; their approvers are notified too.' : 'Try another filter.'}
              />
            </Card>
          ) : status === 'pending' ? (
            <div className="grid grid-cols-1 gap-4 2xl:grid-cols-2">
              {list.map((a) => (
                <ApprovalCard key={a.id} approval={a} />
              ))}
            </div>
          ) : (
            <SectionCard title="Decisions" bodyClassName="p-0">
              <Table>
                <THead>
                  <TH>Approval</TH>
                  <TH>Bot</TH>
                  <TH>Outcome</TH>
                  <TH>By</TH>
                  <TH>Asked</TH>
                  <TH>Comment</TH>
                </THead>
                <tbody>
                  {list.map((a) => (
                    <TR key={a.id} onClick={() => setParam('id', a.id)}>
                      <TD className="font-medium text-zinc-100">{a.title}</TD>
                      <TD>
                        <Link to={`/rpa/runs/${a.runId}`} onClick={(e) => e.stopPropagation()} className="text-zinc-300 hover:text-accent-200">
                          {a.botName} <span className="text-zinc-500">#{a.runNumber}</span>
                        </Link>
                      </TD>
                      <TD>
                        <ApprovalStatusBadge status={a.status} />
                      </TD>
                      <TD className="text-zinc-400">{a.decidedByName ?? '—'}</TD>
                      <TD className="text-zinc-400">
                        <RelativeTime value={a.requestedAt} />
                      </TD>
                      <TD className="max-w-80">
                        <span className="line-clamp-1 text-xs text-zinc-400">{a.comment ?? ''}</span>
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </SectionCard>
          )
        }
      </QueryState>
      {openId && <ApprovalModal id={openId} onClose={() => setParam('id', null)} />}
    </div>
  );
}

/** Opened from notification links (/rpa/approvals?id=…), whatever the filter. */
function ApprovalModal({ id, onClose }: { id: string; onClose: () => void }) {
  const approval = useQuery({ queryKey: ['rpa', 'approval', id], queryFn: () => rpaApi.approval(id) });
  return (
    <Modal open onClose={onClose} title="Approval" size="lg">
      <QueryState query={approval}>{(a) => <ApprovalCard approval={a} className="border-0 bg-transparent shadow-none" />}</QueryState>
    </Modal>
  );
}
