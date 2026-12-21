import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ListTodo, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { RpaQueue } from '@shared/rpa';
import { EmptyState, PageHeader, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, NumberInput, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { rpaApi, useRpaBots, useRpaQueues } from './api';
import { RpaNav } from './parts';

export const QUEUE_STATUS_META = {
  new: { label: 'New', text: 'text-zinc-300', bar: 'bg-zinc-500' },
  in_progress: { label: 'In progress', text: 'text-sky-300', bar: 'bg-sky-400' },
  done: { label: 'Done', text: 'text-emerald-300', bar: 'bg-emerald-500' },
  failed: { label: 'Failed', text: 'text-rose-300', bar: 'bg-rose-500' },
} as const;

/** Share of items in each status, as one bar. */
export function QueueBar({ counts, className }: { counts: RpaQueue['counts']; className?: string }) {
  const total = counts.new + counts.in_progress + counts.done + counts.failed;
  return (
    <div className={clsx('flex h-1.5 overflow-hidden rounded-full bg-zinc-800', className)}>
      {total > 0 &&
        (['done', 'in_progress', 'new', 'failed'] as const).map((s) =>
          counts[s] ? <div key={s} className={QUEUE_STATUS_META[s].bar} style={{ width: `${(counts[s] / total) * 100}%` }} title={`${QUEUE_STATUS_META[s].label}: ${counts[s]}`} /> : null,
        )}
    </div>
  );
}

export default function Queues() {
  useDocumentTitle('RPA work queues');
  const queues = useRpaQueues();
  const canEdit = useCan('responder');
  const [editing, setEditing] = useState(false);
  return (
    <div>
      <PageHeader
        icon={<ListTodo />}
        title="Work queues"
        description="Items of work, such as invoices or tickets, that a bot processes one by one with retries, deadlines and an audit trail. Your apps add items over the API."
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing(true)}>
              New queue
            </Button>
          )
        }
      />
      <RpaNav />
      <QueryState query={queues}>
        {(list) =>
          list.length === 0 ? (
            <Card>
              <EmptyState
                icon={<ListTodo />}
                title="No work queues yet"
                description="Create a queue, attach the bot that works it, then add items from the API, a bot or by hand. Each item starts a run."
                action={
                  canEdit && (
                    <Button variant="primary" icon={<Plus />} onClick={() => setEditing(true)}>
                      New queue
                    </Button>
                  )
                }
              />
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <Table>
                <THead>
                  <TH>Queue</TH>
                  <TH>Worked by</TH>
                  <TH className="text-right">New</TH>
                  <TH className="text-right">In progress</TH>
                  <TH className="text-right">Failed</TH>
                  <TH className="text-right">Overdue</TH>
                  <TH className="text-right">Done in 24h</TH>
                  <TH className="w-40">Progress</TH>
                </THead>
                <tbody>
                  {list.map((q) => (
                    <TR key={q.id}>
                      <TD className="max-w-[22rem]">
                        <Link to={`/rpa/queues/${q.id}`} className="font-medium text-zinc-100 hover:text-accent-200">
                          {q.name}
                        </Link>
                        {q.description && <p className="truncate text-xs text-zinc-500">{q.description}</p>}
                      </TD>
                      <TD className="text-xs">
                        {q.botId ? (
                          <Link to={`/rpa/bots/${q.botId}`} className="text-zinc-300 hover:text-accent-200">
                            {q.botName}
                          </Link>
                        ) : (
                          <span className="text-amber-300/90">No bot attached</span>
                        )}
                      </TD>
                      <TD className="tabular text-right text-zinc-200">{q.counts.new.toLocaleString()}</TD>
                      <TD className="tabular text-right text-sky-300">{q.counts.in_progress.toLocaleString()}</TD>
                      <TD className={clsx('tabular text-right', q.counts.failed ? 'text-rose-300' : 'text-zinc-500')}>{q.counts.failed.toLocaleString()}</TD>
                      <TD className={clsx('tabular text-right', q.overdue ? 'text-amber-300' : 'text-zinc-500')}>{q.overdue.toLocaleString()}</TD>
                      <TD className="tabular text-right text-zinc-200">{q.throughput24h.toLocaleString()}</TD>
                      <TD>
                        <QueueBar counts={q.counts} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </Card>
          )
        }
      </QueryState>
      {editing && <QueueModal queue={null} onClose={() => setEditing(false)} />}
    </div>
  );
}

export function QueueModal({ queue, onClose }: { queue: RpaQueue | null; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const bots = useRpaBots();
  const [name, setName] = useState(queue?.name ?? '');
  const [description, setDescription] = useState(queue?.description ?? '');
  const [botId, setBotId] = useState(queue?.botId ?? '');
  const [maxAttempts, setMaxAttempts] = useState(queue?.maxAttempts ?? 3);
  const [sla, setSla] = useState<number | null>(queue?.slaMinutes ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    const body = { name: name.trim(), description, botId: botId || null, maxAttempts, slaMinutes: sla };
    try {
      const out = queue ? await rpaApi.updateQueue(queue.id, body) : await rpaApi.createQueue(body);
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success(queue ? 'Queue saved' : `Created ${out.name}`);
      onClose();
      if (!queue) navigate(`/rpa/queues/${out.id}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={queue ? `Edit ${queue.name}` : 'New work queue'}
      icon={<ListTodo />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!name.trim()} onClick={() => void save()}>
            {queue ? 'Save' : 'Create queue'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Supplier invoices" maxLength={120} autoFocus />
        </Field>
        <Field label="Description" hint="Optional">
          <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Invoices from the AP inbox, entered into the ERP by the Invoice entry bot" />
        </Field>
        <Field label="Worked by" hint="Each new item starts a run of this bot with the item as its input. Without a bot, items wait.">
          <Select value={botId} onChange={(e) => setBotId(e.target.value)} placeholder="No bot (items wait)" options={(bots.data ?? []).map((b) => ({ value: b.id, label: b.name }))} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Attempts per item" hint="A failed item is retried until it has used them all.">
            <NumberInput value={maxAttempts} onChange={(v) => setMaxAttempts(v ?? 1)} min={1} max={20} />
          </Field>
          <Field label="Deadline" hint="Items not done in time count as overdue. Empty for none.">
            <NumberInput value={sla} onChange={setSla} min={1} max={525_600} suffix="min" />
          </Field>
        </div>
        {error && <p className="rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs whitespace-pre-wrap text-rose-200">{error}</p>}
      </div>
    </Modal>
  );
}
