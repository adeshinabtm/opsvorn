import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowUpRight, ChevronDown, ChevronRight, ListTodo, MoreHorizontal, Pencil, Plus, RotateCcw, Trash2, TriangleAlert } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { RpaBot, RpaQueue, RpaQueueItem } from '@shared/rpa';
import { CodeBlock, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, KeyValueEditor, SegmentedControl, Select, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, buttonClass, Card, IconButton, type BadgeTone } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { rpaApi, useRpaBot, useRpaQueue, useRpaQueueItems } from './api';
import { CsvDrop } from './Datasets';
import { KeyValues, RpaNav } from './parts';
import { QUEUE_STATUS_META, QueueBar, QueueModal } from './Queues';

type ItemStatus = RpaQueueItem['status'];
const STATUSES: ItemStatus[] = ['new', 'in_progress', 'done', 'failed'];
const STATUS_TONE: Record<ItemStatus, BadgeTone> = { new: 'neutral', in_progress: 'sky', done: 'emerald', failed: 'rose' };
const MAX_PER_REQUEST = 1000;

export default function QueueDetail() {
  const { id } = useParams();
  const queue = useRpaQueue(id);
  return <QueryState query={queue}>{(q) => <QueuePage key={q.id} q={q} />}</QueryState>;
}

/** Normal priority (5) is the default and gets no tag. */
function priorityTag(p: number): { label: string; className: string } | null {
  if (p === 5) return null;
  if (p >= 10) return { label: 'High priority', className: 'text-orange-300' };
  if (p <= 0) return { label: 'Low priority', className: 'text-zinc-500' };
  return { label: `Priority ${p}`, className: p > 5 ? 'text-orange-300/80' : 'text-zinc-400' };
}

const isOverdue = (item: RpaQueueItem) => Boolean(item.deadline && (item.status === 'new' || item.status === 'in_progress') && Date.parse(item.deadline) < Date.now());

function minutesLabel(m: number): string {
  if (m % 1440 === 0) return `${m / 1440} day${m === 1440 ? '' : 's'}`;
  if (m % 60 === 0) return `${m / 60} hour${m === 60 ? '' : 's'}`;
  return `${m} minute${m === 1 ? '' : 's'}`;
}

function QueuePage({ q }: { q: RpaQueue }) {
  useDocumentTitle(q.name);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [params, setParams] = useSearchParams();
  const raw = params.get('status');
  const status = STATUSES.includes(raw as ItemStatus) ? (raw as ItemStatus) : null;
  const items = useRpaQueueItems(q.id, status ?? undefined);
  const bot = useRpaBot(q.botId ?? undefined);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const total = q.counts.new + q.counts.in_progress + q.counts.done + q.counts.failed;

  const setStatus = (s: ItemStatus | null) =>
    setParams(
      (p) => {
        if (s) p.set('status', s);
        else p.delete('status');
        return p;
      },
      { replace: true },
    );

  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete ${q.name}?`,
      message: `Its ${total.toLocaleString()} item${total === 1 ? '' : 's'} are deleted and ${q.botName ?? 'no bot'} stops working it. Runs stay in the history.`,
      confirmLabel: 'Delete queue',
      danger: true,
      typeToConfirm: total > 0 ? q.name : undefined,
    });
    if (!ok) return;
    try {
      await rpaApi.deleteQueue(q.id);
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success(`Deleted ${q.name}`);
      navigate('/rpa/queues');
    } catch (err) {
      toast.error('Could not delete the queue', { description: errorMessage(err) });
    }
  };

  const problem = !q.botId
    ? 'No bot works this queue, so new items wait. Edit the queue to attach one.'
    : bot.data && !bot.data.published
      ? `${bot.data.name} has no published version yet. Publish it so it starts on the waiting items.`
      : bot.data && !bot.data.enabled
        ? `${bot.data.name} is disabled, so new items wait until it is enabled again.`
        : null;

  return (
    <div>
      <PageHeader
        icon={<ListTodo />}
        back={{ to: '/rpa/queues', label: 'Work queues' }}
        title={q.name}
        description={q.description || undefined}
        meta={
          <>
            {q.botId ? (
              <span>
                Worked by{' '}
                <Link to={`/rpa/bots/${q.botId}`} className="text-zinc-300 hover:text-accent-200">
                  {q.botName}
                </Link>
              </span>
            ) : (
              <span className="text-amber-300/90">No bot attached</span>
            )}
            <span>Up to {q.maxAttempts} attempt{q.maxAttempts === 1 ? '' : 's'} per item</span>
            <span>{q.slaMinutes ? `Items due within ${minutesLabel(q.slaMinutes)}` : 'No deadline'}</span>
          </>
        }
        actions={
          canEdit && (
            <>
              <Button variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
                Add items
              </Button>
              <Button icon={<Pencil />} onClick={() => setEditing(true)}>
                Edit
              </Button>
              <Menu
                align="right"
                trigger={({ toggle }) => (
                  <IconButton label="More actions" variant="secondary" onClick={toggle}>
                    <MoreHorizontal />
                  </IconButton>
                )}
                items={[{ label: 'Delete queue', icon: <Trash2 />, danger: true, onClick: () => void remove() }]}
              />
            </>
          )
        }
      />
      <RpaNav />
      {problem && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2.5 text-sm text-amber-100">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-300" />
          {problem}
        </div>
      )}
      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {STATUSES.map((s) => (
          <button key={s} type="button" onClick={() => setStatus(status === s ? null : s)} className="cursor-pointer text-left">
            <Stat
              label={QUEUE_STATUS_META[s].label}
              value={q.counts[s].toLocaleString()}
              tone={s === 'failed' && q.counts.failed ? 'rose' : s === 'in_progress' && q.counts.in_progress ? 'sky' : s === 'done' ? 'emerald' : 'neutral'}
              className={clsx('h-full transition-colors hover:border-zinc-700', status === s && 'border-accent-500/50 bg-accent-500/[0.05]')}
            />
          </button>
        ))}
        <Stat label="Overdue" value={q.overdue.toLocaleString()} tone={q.overdue ? 'amber' : 'neutral'} sub={q.slaMinutes ? 'Past their deadline' : 'No deadline set'} />
        <Stat label="Done in 24h" value={q.throughput24h.toLocaleString()} sub={<QueueBar counts={q.counts} className="mt-1.5" />} />
      </div>
      <div className="grid gap-4 xl:grid-cols-[1fr_20rem]">
        <Card className="min-w-0 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-4 py-2.5">
            <SegmentedControl
              size="sm"
              value={status ?? 'all'}
              onChange={(v) => setStatus(v === 'all' ? null : (v as ItemStatus))}
              options={[{ value: 'all', label: 'All', count: total }, ...STATUSES.map((s) => ({ value: s, label: QUEUE_STATUS_META[s].label, count: q.counts[s] }))]}
            />
            <span className="text-xs text-zinc-500">Newest first · up to 200</span>
          </div>
          <QueryState query={items}>
            {(list) =>
              list.length === 0 ? (
                <EmptyState
                  compact
                  icon={<ListTodo />}
                  title={status ? `No ${QUEUE_STATUS_META[status].label.toLowerCase()} items` : 'The queue is empty'}
                  description={status ? undefined : 'Add items by hand, from a CSV, or from your apps with the API.'}
                  action={
                    canEdit &&
                    !status && (
                      <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
                        Add items
                      </Button>
                    )
                  }
                />
              ) : (
                <ItemsTable q={q} items={list} canEdit={canEdit} />
              )
            }
          </QueryState>
        </Card>
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Add items from your app" description="Any service with an API key (responder or above) can feed the queue.">
            <CodeBlock
              wrap
              code={`curl -X POST ${location.origin}/api/v1/rpa/queues/${q.id}/items \\
  -H 'Authorization: Bearer vgl_…' \\
  -H 'Content-Type: application/json' \\
  -d '{"items":[{"reference":"INV-1042","priority":"high","data":{${sampleData(bot.data)}}}]}'`}
            />
            <p className="mt-2 text-xs text-zinc-500">
              Up to {MAX_PER_REQUEST.toLocaleString()} items per request. Each item&rsquo;s data becomes the bot&rsquo;s inputs; an input named <code className="font-mono">item</code> receives the whole item as JSON.
            </p>
          </SectionCard>
          {bot.data && <BotInputs bot={bot.data} />}
        </div>
      </div>
      {adding && <AddItemsModal q={q} bot={bot.data ?? null} onClose={() => setAdding(false)} />}
      {editing && <QueueModal queue={q} onClose={() => setEditing(false)} />}
    </div>
  );
}

function botInputs(bot: RpaBot | null | undefined) {
  return (bot?.published ?? bot?.draft)?.inputs ?? [];
}

function sampleData(bot: RpaBot | null | undefined): string {
  const inputs = botInputs(bot).filter((i) => i.name !== 'item' && i.name !== 'reference');
  if (!inputs.length) return '"amount":129.5';
  return inputs
    .slice(0, 3)
    .map((i) => `"${i.name}":${i.type === 'number' ? '1' : i.type === 'boolean' ? 'true' : '"…"'}`)
    .join(',');
}

function BotInputs({ bot }: { bot: RpaBot }) {
  const inputs = botInputs(bot);
  return (
    <SectionCard title={`What ${bot.name} reads`} description="Item data keys that match these inputs are passed to each run.">
      {inputs.length === 0 ? (
        <p className="text-sm text-zinc-500">The bot has no inputs, so it sees only the item&rsquo;s reference.</p>
      ) : (
        <ul className="flex flex-col gap-1.5 text-sm">
          {inputs.map((i) => (
            <li key={i.name} className="flex items-baseline justify-between gap-3">
              <span className="font-mono text-xs text-zinc-200">
                {i.name}
                {i.required && <span className="text-rose-300">*</span>}
              </span>
              <span className="truncate text-xs text-zinc-500">{i.name === 'item' ? 'the whole item (JSON)' : i.name === 'reference' ? 'the item reference' : i.type}</span>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function ItemsTable({ q, items, canEdit }: { q: RpaQueue; items: RpaQueueItem[]; canEdit: boolean }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['rpa', 'queue', q.id] });
  const retry = async (item: RpaQueueItem) => {
    try {
      await rpaApi.retryQueueItem(q.id, item.id);
      toast.success(`${item.reference || 'The item'} is back in the queue`);
      refresh();
    } catch (err) {
      toast.error('Could not retry the item', { description: errorMessage(err) });
    }
  };
  const remove = async (item: RpaQueueItem) => {
    if (!(await confirmDialog({ title: `Delete ${item.reference || 'this item'}?`, message: 'The item leaves the queue. Its runs stay in the history.', confirmLabel: 'Delete item', danger: true }))) return;
    try {
      await rpaApi.deleteQueueItem(q.id, item.id);
      refresh();
    } catch (err) {
      toast.error('Could not delete the item', { description: errorMessage(err) });
    }
  };
  return (
    <Table>
      <THead>
        <TH className="w-8" />
        <TH>Reference</TH>
        <TH>Status</TH>
        <TH className="text-right">Tries</TH>
        <TH>Deadline</TH>
        <TH>Added</TH>
        <TH className={canEdit ? 'w-24' : 'w-10'} />
      </THead>
      <tbody>
        {items.map((item) => {
          const expanded = open === item.id;
          const pr = priorityTag(item.priority);
          const overdue = isOverdue(item);
          return (
            <Fragment key={item.id}>
              <TR onClick={() => setOpen(expanded ? null : item.id)} selected={expanded}>
                <TD className="text-zinc-500">{expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</TD>
                <TD className="max-w-[16rem]">
                  <div className="flex items-baseline gap-2">
                    <span className="truncate font-mono text-xs text-zinc-100">{item.reference || <span className="text-zinc-500">(no reference)</span>}</span>
                    {pr && <span className={clsx('shrink-0 text-[11px] whitespace-nowrap', pr.className)}>{pr.label}</span>}
                  </div>
                  {item.lastError ? (
                    <div className="truncate text-xs text-rose-300/90" title={item.lastError}>
                      {item.lastError}
                    </div>
                  ) : (
                    <div className="truncate text-xs text-zinc-500">{dataPreview(item.data)}</div>
                  )}
                </TD>
                <TD>
                  <Badge tone={STATUS_TONE[item.status]}>{QUEUE_STATUS_META[item.status].label}</Badge>
                </TD>
                <TD className={clsx('tabular text-right text-xs whitespace-nowrap', item.status === 'failed' ? 'text-rose-300' : 'text-zinc-300')} title={`Attempt ${item.attempts} of ${q.maxAttempts}`}>
                  {item.attempts} / {q.maxAttempts}
                </TD>
                <TD className={clsx('text-xs whitespace-nowrap', overdue ? 'font-medium text-amber-300' : 'text-zinc-400')} title={item.deadline ? `Due ${formatDateTime(item.deadline)}` : undefined}>
                  {!item.deadline ? (
                    <span className="text-zinc-600">—</span>
                  ) : item.status === 'done' && item.finishedAt ? (
                    Date.parse(item.finishedAt) <= Date.parse(item.deadline) ? (
                      <span className="text-emerald-300/90">Met</span>
                    ) : (
                      <span className="text-amber-300">Done late</span>
                    )
                  ) : (
                    <>
                      {overdue && 'Overdue · '}
                      <RelativeTime value={item.deadline} />
                    </>
                  )}
                </TD>
                <TD className="text-xs whitespace-nowrap text-zinc-400">
                  <RelativeTime value={item.createdAt} />
                </TD>
                <TD className="text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                  {item.runId && (
                    <Link to={`/rpa/runs/${item.runId}`} aria-label="Open run" title="Open run" className={clsx(buttonClass('ghost', 'xs'), 'size-6 px-0 [&_svg]:size-3.5')}>
                      <ArrowUpRight />
                    </Link>
                  )}
                  {canEdit && (item.status === 'failed' || item.status === 'done') && (
                    <IconButton size="sm" label="Process again" onClick={() => void retry(item)}>
                      <RotateCcw />
                    </IconButton>
                  )}
                  {canEdit && item.status !== 'in_progress' && (
                    <IconButton size="sm" label="Delete item" onClick={() => void remove(item)}>
                      <Trash2 />
                    </IconButton>
                  )}
                </TD>
              </TR>
              {expanded && (
                <tr className="border-b border-zinc-800/50 bg-zinc-950/40">
                  <td colSpan={7} className="px-4 py-3">
                    <div className="grid gap-4 md:grid-cols-2">
                      <div>
                        <h4 className="mb-2 text-xs font-medium tracking-wide text-zinc-500 uppercase">Data</h4>
                        <KeyValues values={item.data} empty="No data." />
                      </div>
                      <div>
                        <h4 className="mb-2 text-xs font-medium tracking-wide text-zinc-500 uppercase">Output</h4>
                        <KeyValues values={item.output ?? {}} empty={item.status === 'done' ? 'The run returned no outputs.' : 'Not processed yet.'} />
                      </div>
                    </div>
                    {item.lastError && (
                      <div className="mt-3">
                        <h4 className="mb-1 text-xs font-medium tracking-wide text-zinc-500 uppercase">Last error</h4>
                        <p className="rounded-md border border-rose-500/20 bg-rose-500/[0.05] px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap text-rose-200">{item.lastError}</p>
                      </div>
                    )}
                    <p className="mt-3 text-xs text-zinc-500">
                      Added {formatDateTime(item.createdAt)}
                      {item.startedAt && ` · started ${formatDateTime(item.startedAt)}`}
                      {item.finishedAt && ` · finished ${formatDateTime(item.finishedAt)}`}
                      {item.runId && (
                        <>
                          {' · '}
                          <Link to={`/rpa/runs/${item.runId}`} className="text-accent-300 hover:text-accent-200">
                            Open the latest run
                          </Link>
                        </>
                      )}
                    </p>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}

function dataPreview(data: Record<string, unknown>): string {
  const entries = Object.entries(data ?? {});
  if (!entries.length) return 'No data';
  return entries
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

// ------------------------------------------------------------------ adding items

type Draft = { reference?: string; data: Record<string, unknown>; priority?: 'low' | 'normal' | 'high'; deadline?: string | null };

/** Number and boolean text becomes a number or boolean when it reads back the same (so "00123" stays text). */
function guessValue(s: string): unknown {
  const t = s.trim();
  if (t === 'true' || t === 'false') return t === 'true';
  if (t !== '' && /^-?\d+(\.\d+)?$/.test(t) && String(Number(t)) === t) return Number(t);
  return s;
}

function toPriority(v: unknown): Draft['priority'] {
  const s = String(v ?? '')
    .trim()
    .toLowerCase();
  return s === 'low' || s === 'normal' || s === 'high' ? s : undefined;
}

/** Minimal RFC 4180 reader for the CSV import (quoted fields, doubled quotes, CRLF). */
function parseCsvText(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const first = src.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = [',', ';', '\t', '|'].reduce((best, d) => (first.split(d).length > first.split(best).length ? d : best), ',');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function fromCsv(text: string): Draft[] {
  const table = parseCsvText(text);
  if (table.length < 2) throw new Error('The CSV needs a header line and at least one row');
  const header = table[0]!.map((h) => h.trim());
  return table.slice(1).map((r) => {
    const d: Draft = { data: {} };
    header.forEach((h, i) => {
      const v = r[i] ?? '';
      const key = h.toLowerCase();
      if (key === 'reference') d.reference = v.trim();
      else if (key === 'priority' && toPriority(v)) d.priority = toPriority(v);
      else if (key === 'deadline' && v.trim()) d.deadline = v.trim();
      else if (h) d.data[h] = guessValue(v);
    });
    return d;
  });
}

const ITEM_KEYS = ['reference', 'data', 'priority', 'deadline'];

function fromJson(text: string): Draft[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`That is not valid JSON: ${(err as Error).message}`);
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.map((x, i) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error(`Item ${i + 1} is not an object`);
    const o = x as Record<string, unknown>;
    // Objects without item fields are the data itself.
    if (!Object.keys(o).some((k) => ITEM_KEYS.includes(k))) return { data: o };
    if (o.data !== undefined && (typeof o.data !== 'object' || o.data === null || Array.isArray(o.data))) throw new Error(`Item ${i + 1}: "data" must be an object`);
    return {
      reference: o.reference === undefined ? undefined : String(o.reference),
      data: (o.data as Record<string, unknown>) ?? {},
      priority: toPriority(o.priority),
      deadline: typeof o.deadline === 'string' ? o.deadline : undefined,
    };
  });
}

function AddItemsModal({ q, bot, onClose }: { q: RpaQueue; bot: RpaBot | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<'form' | 'csv' | 'json'>('form');
  const [reference, setReference] = useState('');
  const [priority, setPriority] = useState<'low' | 'normal' | 'high'>('normal');
  const [data, setData] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      botInputs(bot)
        .filter((i) => i.name !== 'item' && i.name !== 'reference')
        .map((i) => [i.name, '']),
    ),
  );
  const [csv, setCsv] = useState('');
  const [json, setJson] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsed = useMemo((): { drafts: Draft[]; error: string | null } => {
    try {
      if (mode === 'form') {
        const values = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, guessValue(v)]));
        return { drafts: reference.trim() || Object.keys(values).length ? [{ reference: reference.trim(), data: values, priority }] : [], error: null };
      }
      const text = mode === 'csv' ? csv : json;
      if (!text.trim()) return { drafts: [], error: null };
      return { drafts: mode === 'csv' ? fromCsv(text) : fromJson(text), error: null };
    } catch (err) {
      return { drafts: [], error: (err as Error).message };
    }
  }, [mode, reference, priority, data, csv, json]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    let added = 0;
    try {
      for (let i = 0; i < parsed.drafts.length; i += MAX_PER_REQUEST) {
        const res = await rpaApi.addQueueItems(q.id, parsed.drafts.slice(i, i + MAX_PER_REQUEST));
        added += res.added;
      }
      toast.success(`Added ${added.toLocaleString()} item${added === 1 ? '' : 's'} to ${q.name}`);
      onClose();
    } catch (err) {
      setError(added ? `Added ${pluralize(added, 'item')}, then: ${errorMessage(err)}` : errorMessage(err));
    } finally {
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      setBusy(false);
    }
  };

  const count = parsed.drafts.length;
  return (
    <Modal
      open
      onClose={onClose}
      title={`Add items to ${q.name}`}
      description={q.botName ? `${q.botName} starts a run for each new item, highest priority first.` : 'No bot works this queue yet, so the items wait.'}
      icon={<Plus />}
      size="lg"
      footer={
        <>
          <span className="mr-auto text-xs text-zinc-500">{count ? `${count.toLocaleString()} item${count === 1 ? '' : 's'} ready` : 'Nothing to add yet'}</span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!count || Boolean(parsed.error)} onClick={() => void submit()}>
            Add {count > 1 ? `${count.toLocaleString()} items` : 'item'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <SegmentedControl
          value={mode}
          onChange={setMode}
          options={[
            { value: 'form', label: 'One item' },
            { value: 'csv', label: 'CSV' },
            { value: 'json', label: 'JSON' },
          ]}
        />
        {mode === 'form' && (
          <>
            <div className="grid grid-cols-[1fr_10rem] gap-3">
              <Field label="Reference" hint="How people find the item, such as an invoice or ticket number.">
                <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="INV-1042" maxLength={200} mono autoFocus />
              </Field>
              <Field label="Priority">
                <Select
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as typeof priority)}
                  options={[
                    { value: 'high', label: 'High' },
                    { value: 'normal', label: 'Normal' },
                    { value: 'low', label: 'Low' },
                  ]}
                />
              </Field>
            </div>
            <Field label="Data" hint="Passed to the bot as inputs. Numbers and true/false are converted.">
              <KeyValueEditor value={data} onChange={setData} keyPlaceholder="input" valuePlaceholder="value" addLabel="Add a value" />
            </Field>
          </>
        )}
        {mode === 'csv' && (
          <>
            <CsvDrop onText={(text) => setCsv(text)}>
              <p className="text-sm text-zinc-300">Drop a CSV with a header line</p>
              <p className="text-xs text-zinc-500">
                Columns named <code className="font-mono">reference</code>, <code className="font-mono">priority</code> and <code className="font-mono">deadline</code> set those fields; the rest become data.
              </p>
            </CsvDrop>
            <Textarea mono rows={6} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={'reference,vendor,amount\nINV-1042,Northwind,129.50'} />
          </>
        )}
        {mode === 'json' && (
          <Field label="Items" hint='An array of {"reference", "data", "priority", "deadline"}, or plain objects used as data.'>
            <Textarea
              mono
              rows={9}
              value={json}
              onChange={(e) => setJson(e.target.value)}
              placeholder={'[\n  { "reference": "INV-1042", "priority": "high", "data": { "vendor": "Northwind", "amount": 129.5 } },\n  { "reference": "INV-1043", "data": { "vendor": "Contoso", "amount": 88 } }\n]'}
            />
          </Field>
        )}
        {parsed.error && <p className="text-xs text-rose-300">{parsed.error}</p>}
        {mode !== 'form' && count > 0 && !parsed.error && (
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2">
            <p className="mb-1.5 text-xs font-medium text-zinc-400">First items</p>
            <ul className="flex flex-col gap-1">
              {parsed.drafts.slice(0, 4).map((d, i) => (
                <li key={i} className="flex min-w-0 items-baseline gap-2 text-xs">
                  <span className="shrink-0 font-mono text-zinc-200">{d.reference || '(no reference)'}</span>
                  {d.priority && d.priority !== 'normal' && <Badge tone={d.priority === 'high' ? 'orange' : 'neutral'}>{d.priority}</Badge>}
                  <span className="truncate text-zinc-500">{dataPreview(d.data)}</span>
                </li>
              ))}
              {count > 4 && <li className="text-xs text-zinc-500">and {(count - 4).toLocaleString()} more</li>}
            </ul>
          </div>
        )}
        {error && <p className="rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs whitespace-pre-wrap text-rose-200">{error}</p>}
      </div>
    </Modal>
  );
}
