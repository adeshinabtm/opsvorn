import { clsx } from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  CirclePlay,
  ClipboardCheck,
  FileText,
  Flag,
  FlaskConical,
  ListChecks,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Siren,
  SkipForward,
  Trash2,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { DEFAULT_GAMEDAY_CHECKLIST, type ActionItem, type GamedayItem } from '@shared/chaos';
import { EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, MultiSelect, Select, Textarea } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, IconButton, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, fromLocalInput, toLocalInput } from '../../lib/format';
import { useAction, useDocumentTitle, useUsers } from '../../lib/hooks';
import { chaosApi, useDrills, useExperiments, useGameday, useGamedays, type Gameday, type GamedayInput, type GamedaySummary } from './api';
import { KillSwitchBanner, newId } from './common';
import { ChaosHeader } from './Experiments';

const STATUS_TONE: Record<GamedaySummary['status'], BadgeTone> = { planned: 'neutral', running: 'sky', completed: 'emerald', cancelled: 'slate' };

function GamedayStatus({ status }: { status: GamedaySummary['status'] }) {
  return (
    <Badge tone={STATUS_TONE[status]} className={status === 'running' ? 'animate-pulse' : undefined}>
      {status === 'running' ? 'In progress' : status}
    </Badge>
  );
}

export function GamedayList() {
  useDocumentTitle('Game days');
  const canEdit = useCan('responder');
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const q = useGamedays();
  return (
    <div>
      <ChaosHeader
        title="Chaos engineering"
        description="Game days bring the team together to run experiments and fire drills in order, take notes, and leave with an after-action report."
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
              Plan a game day
            </Button>
          )
        }
      />
      <GamedayModal open={creating} onClose={() => setCreating(false)} onSaved={(g) => navigate(`/chaos/gamedays/${g.id}`)} />
      <QueryState query={q}>
        {(rows) =>
          rows.length === 0 ? (
            <EmptyState
              icon={<CalendarClock />}
              title="No game days planned"
              description="Pick a date, invite the team, line up the experiments and drills to run, and Opsvorn keeps the run sheet, the timeline and the after-action report."
              action={
                canEdit && (
                  <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                    Plan a game day
                  </Button>
                )
              }
            />
          ) : (
            <div className="overflow-hidden rounded-xl border border-zinc-800">
              <Table>
                <THead>
                  <TH>Game day</TH>
                  <TH>Status</TH>
                  <TH>When</TH>
                  <TH>Facilitator</TH>
                  <TH>Run sheet</TH>
                  <TH>Checklist</TH>
                </THead>
                <tbody>
                  {rows.map((g) => (
                    <TR key={g.id} onClick={() => navigate(`/chaos/gamedays/${g.id}`)}>
                      <TD>
                        <div className="text-[13px] font-medium text-zinc-100">{g.name}</div>
                        {g.description && <div className="max-w-md truncate text-[11px] text-zinc-500">{g.description}</div>}
                      </TD>
                      <TD>
                        <GamedayStatus status={g.status} />
                      </TD>
                      <TD className="text-xs text-zinc-300">
                        {g.startedAt ? formatDateTime(g.startedAt) : g.scheduledAt ? formatDateTime(g.scheduledAt) : <span className="text-zinc-600">Unscheduled</span>}
                      </TD>
                      <TD className="text-xs text-zinc-300">{g.facilitatorName ?? '—'}</TD>
                      <TD className="tabular text-xs text-zinc-300">
                        {g.done}/{g.items.length} done
                      </TD>
                      <TD className="tabular text-xs text-zinc-400">
                        {g.checklist.filter((c) => c.done).length}/{g.checklist.length}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          )
        }
      </QueryState>
    </div>
  );
}

// ---------------------------------------------------------------- plan / edit

type Draft = Required<Pick<GamedayInput, 'name' | 'description' | 'scheduledAt' | 'facilitatorId' | 'participants'>> & {
  items: Array<{ id: string; kind: 'experiment' | 'drill'; refId: string; name: string; locked: boolean }>;
  checklist: Array<{ id: string; text: string; done: boolean; existing: boolean }>;
};

function GamedayModal({ open, onClose, gameday, onSaved }: { open: boolean; onClose: () => void; gameday?: Gameday; onSaved?: (g: Gameday) => void }) {
  const users = useUsers();
  const experiments = useExperiments();
  const drills = useDrills();
  const blank = (): Draft => ({
    name: '',
    description: '',
    scheduledAt: null,
    facilitatorId: null,
    participants: [],
    items: [],
    checklist: DEFAULT_GAMEDAY_CHECKLIST.map((text) => ({ id: newId('c'), text, done: false, existing: false })),
  });
  const [form, setForm] = useState<Draft>(blank);
  useEffect(() => {
    if (!open) return;
    setForm(
      gameday
        ? {
            name: gameday.name,
            description: gameday.description,
            scheduledAt: gameday.scheduledAt,
            facilitatorId: gameday.facilitatorId,
            participants: gameday.participants,
            items: gameday.items.map((i) => ({ id: i.id, kind: i.kind, refId: i.refId, name: i.name, locked: Boolean(i.runId || i.status) })),
            checklist: gameday.checklist.map((c) => ({ id: c.id, text: c.text, done: c.done, existing: true })),
          }
        : blank(),
    );
  }, [open, gameday]);
  const save = useAction(
    () => {
      const body: GamedayInput = {
        name: form.name.trim(),
        description: form.description,
        scheduledAt: form.scheduledAt,
        facilitatorId: form.facilitatorId,
        participants: form.participants,
        items: form.items.map((i) => (gameday?.items.some((x) => x.id === i.id) ? { id: i.id, kind: i.kind, refId: i.refId } : { kind: i.kind, refId: i.refId })),
        checklist: form.checklist.filter((c) => c.text.trim()).map((c) => (c.existing ? { id: c.id, text: c.text.trim(), done: c.done } : { text: c.text.trim() })),
      };
      return gameday ? chaosApi.updateGameday(gameday.id, body) : chaosApi.createGameday(body);
    },
    {
      invalidate: [['chaos']],
      success: gameday ? 'Game day saved' : 'Game day planned',
      onSuccess: (g) => {
        onClose();
        onSaved?.(g);
      },
    },
  );
  const people = (users.data ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }));
  const move = (from: number, to: number) => {
    const items = [...form.items];
    const [it] = items.splice(from, 1);
    items.splice(to, 0, it!);
    setForm({ ...form, items });
  };
  const add = (kind: 'experiment' | 'drill', refId: string) => {
    const name = kind === 'experiment' ? experiments.data?.find((e) => e.id === refId)?.name : drills.data?.find((d) => d.id === refId)?.name;
    if (!refId || !name) return;
    setForm({ ...form, items: [...form.items, { id: newId('i'), kind, refId, name, locked: false }] });
  };
  const problem = !form.name.trim() ? 'Name the game day.' : null;
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      title={gameday ? 'Edit game day' : 'Plan a game day'}
      icon={<CalendarClock />}
      footer={
        <>
          <span className="mr-auto text-xs text-amber-300">{problem}</span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={Boolean(problem)} loading={save.isPending} onClick={() => save.mutate()}>
            {gameday ? 'Save' : 'Plan game day'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <FormGrid>
          <Field label="Name" required>
            <Input autoFocus value={form.name} placeholder="Q3 payments game day" onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="When" hint="Shown on the list; the game day starts when you press Start.">
            <Input type="datetime-local" value={toLocalInput(form.scheduledAt)} onChange={(e) => setForm({ ...form, scheduledAt: fromLocalInput(e.target.value) })} />
          </Field>
        </FormGrid>
        <Field label="Goal">
          <Textarea rows={2} value={form.description} placeholder="Prove checkout survives losing a payments pod and that the right people get paged." onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
        <FormGrid>
          <Field label="Facilitator" hint="Defaults to you.">
            <Select value={form.facilitatorId ?? ''} onChange={(e) => setForm({ ...form, facilitatorId: e.target.value || null })} options={[{ value: '', label: 'Me' }, ...people.map((p) => ({ value: p.value, label: p.label }))]} />
          </Field>
          <Field label="Participants">
            <MultiSelect options={people} value={form.participants} onChange={(participants) => setForm({ ...form, participants })} placeholder="Invite people" />
          </Field>
        </FormGrid>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <div className="text-[13px] font-medium text-zinc-200">Run sheet</div>
            <div className="text-[11px] text-zinc-500">Items run one at a time, in this order.</div>
          </div>
          <ol className="flex flex-col gap-1.5">
            {form.items.map((it, i) => (
              <li key={it.id} className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
                <span className="tabular w-5 text-xs text-zinc-500">{i + 1}.</span>
                {it.kind === 'experiment' ? <FlaskConical className="size-3.5 text-accent-300" /> : <Siren className="size-3.5 text-rose-300" />}
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{it.name}</span>
                {it.locked && <span className="text-[11px] text-zinc-500">already run</span>}
                <IconButton label="Move up" size="sm" disabled={i === 0 || it.locked || form.items[i - 1]!.locked} onClick={() => move(i, i - 1)}>
                  <ArrowUp />
                </IconButton>
                <IconButton label="Move down" size="sm" disabled={i === form.items.length - 1 || it.locked} onClick={() => move(i, i + 1)}>
                  <ArrowDown />
                </IconButton>
                <IconButton label="Remove" size="sm" disabled={it.locked} onClick={() => setForm({ ...form, items: form.items.filter((x) => x.id !== it.id) })}>
                  <X />
                </IconButton>
              </li>
            ))}
            {form.items.length === 0 && <li className="rounded-lg border border-dashed border-zinc-800 px-3 py-4 text-center text-xs text-zinc-500">Add experiments and fire drills to run.</li>}
          </ol>
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Select
              inputSize="sm"
              value=""
              placeholder="+ Add an experiment"
              onChange={(e) => add('experiment', e.target.value)}
              options={(experiments.data ?? []).map((e) => ({ value: e.id, label: `${e.name}${e.environment === 'production' ? ' (production)' : ''}` }))}
            />
            <Select inputSize="sm" value="" placeholder="+ Add a fire drill" onChange={(e) => add('drill', e.target.value)} options={(drills.data ?? []).map((d) => ({ value: d.id, label: d.name }))} />
          </div>
        </div>

        <div>
          <div className="mb-2 text-[13px] font-medium text-zinc-200">Pre-flight checklist</div>
          <div className="flex flex-col gap-1.5">
            {form.checklist.map((c, i) => (
              <div key={c.id} className="flex items-center gap-2">
                <span className="tabular w-5 text-xs text-zinc-500">{i + 1}.</span>
                <Input
                  inputSize="sm"
                  value={c.text}
                  onChange={(e) => setForm({ ...form, checklist: form.checklist.map((x) => (x.id === c.id ? { ...x, text: e.target.value } : x)) })}
                />
                <IconButton label="Remove step" size="sm" onClick={() => setForm({ ...form, checklist: form.checklist.filter((x) => x.id !== c.id) })}>
                  <X />
                </IconButton>
              </div>
            ))}
          </div>
          <Button
            className="mt-2"
            size="xs"
            variant="ghost"
            icon={<Plus />}
            onClick={() => setForm({ ...form, checklist: [...form.checklist, { id: newId('c'), text: '', done: false, existing: false }] })}
          >
            Add step
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- detail

const ITEM_META: Record<string, { label: string; tone: BadgeTone }> = {
  starting: { label: 'Starting', tone: 'sky' },
  queued: { label: 'Queued', tone: 'sky' },
  running: { label: 'Running', tone: 'sky' },
  held: { label: 'Held', tone: 'emerald' },
  acknowledged: { label: 'Acknowledged', tone: 'emerald' },
  completed: { label: 'Completed', tone: 'emerald' },
  failed: { label: 'Failed', tone: 'rose' },
  error: { label: 'Error', tone: 'rose' },
  timed_out: { label: 'Nobody answered', tone: 'rose' },
  inconclusive: { label: 'Inconclusive', tone: 'amber' },
  halted: { label: 'Halted', tone: 'amber' },
  stopped: { label: 'Stopped', tone: 'neutral' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  skipped: { label: 'Skipped', tone: 'slate' },
};

const ACTIVE = new Set(['starting', 'queued', 'running']);

export function GamedayDetail() {
  const { id } = useParams();
  const q = useGameday(id);
  useDocumentTitle(q.data?.name ?? 'Game day');
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [editing, setEditing] = useState(false);
  const inv = { invalidate: [['chaos']] };
  const start = useAction(() => chaosApi.startGameday(id!), { ...inv, success: 'Game day started' });
  const runNext = useAction((itemId: string | null) => chaosApi.runNext(id!, itemId), inv);
  const skip = useAction((itemId: string) => chaosApi.skipItem(id!, itemId), inv);
  const finish = useAction((outcome: 'completed' | 'cancelled') => chaosApi.finishGameday(id!, outcome), { ...inv, success: 'Game day closed. The after-action report is ready.' });
  const remove = useAction(() => chaosApi.deleteGameday(id!), { ...inv, success: 'Game day deleted', onSuccess: () => navigate('/chaos/gamedays') });
  return (
    <QueryState query={q}>
      {(g) => {
        const next = g.items.find((i) => !i.runId && i.status !== 'skipped');
        const busy = g.items.find((i) => i.status && ACTIVE.has(i.status));
        const closed = g.status === 'completed' || g.status === 'cancelled';
        return (
          <div>
            <PageHeader
              title={g.name}
              description={g.description || undefined}
              icon={<CalendarClock />}
              back={{ to: '/chaos/gamedays', label: 'Game days' }}
              meta={
                <>
                  <GamedayStatus status={g.status} />
                  {g.scheduledAt && g.status === 'planned' && <span>planned for {formatDateTime(g.scheduledAt)}</span>}
                  {g.startedAt && (
                    <span>
                      started <RelativeTime value={g.startedAt} />
                    </span>
                  )}
                  {g.endedAt && <span>ended {formatDateTime(g.endedAt)}</span>}
                  {g.facilitatorName && <span>facilitated by {g.facilitatorName}</span>}
                </>
              }
              actions={
                canEdit && (
                  <>
                    {!closed && (
                      <Menu
                        align="right"
                        trigger={({ toggle }) => (
                          <Button variant="ghost" onClick={toggle}>
                            More
                          </Button>
                        )}
                        items={[
                          { label: 'Edit plan', icon: <Pencil />, onClick: () => setEditing(true) },
                          g.status === 'running'
                            ? {
                                label: 'Cancel game day',
                                icon: <X />,
                                danger: true,
                                onClick: async () => {
                                  if (await confirmDialog({ title: 'Cancel this game day?', message: 'Anything still running is halted and rolled back.', confirmLabel: 'Cancel game day', danger: true }))
                                    finish.mutate('cancelled');
                                },
                              }
                            : {
                                label: 'Delete',
                                icon: <Trash2 />,
                                danger: true,
                                onClick: async () => {
                                  if (await confirmDialog({ title: `Delete “${g.name}”?`, confirmLabel: 'Delete', danger: true })) remove.mutate();
                                },
                              },
                        ]}
                      />
                    )}
                    {g.status === 'planned' && (
                      <Button variant="primary" icon={<CirclePlay />} loading={start.isPending} onClick={() => start.mutate()}>
                        Start game day
                      </Button>
                    )}
                    {g.status === 'running' && (
                      <>
                        {next && (
                          <Button icon={<Play />} disabled={Boolean(busy)} loading={runNext.isPending} onClick={() => runNext.mutate(null)} title={busy ? `“${busy.name}” is still running` : undefined}>
                            Run “{next.name}”
                          </Button>
                        )}
                        <Button
                          variant={next ? 'secondary' : 'primary'}
                          icon={<Flag />}
                          loading={finish.isPending}
                          onClick={async () => {
                            if (
                              !next ||
                              (await confirmDialog({ title: 'Finish with items left?', message: `${g.items.filter((i) => !i.runId && i.status !== 'skipped').length} run sheet item(s) have not run.`, confirmLabel: 'Finish' }))
                            )
                              finish.mutate('completed');
                          }}
                        >
                          Finish
                        </Button>
                      </>
                    )}
                  </>
                )
              }
            />
            <KillSwitchBanner />
            <GamedayModal open={editing} onClose={() => setEditing(false)} gameday={g} />
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1fr_360px]">
              <div className="flex min-w-0 flex-col gap-5">
                <SectionCard title="Run sheet" icon={<ListChecks />} description={g.status === 'planned' ? 'Start the game day to run items.' : undefined} bodyClassName="p-0">
                  {g.items.length === 0 ? (
                    <div className="px-4 py-8 text-center text-[13px] text-zinc-500">Nothing on the run sheet. Edit the plan to add experiments and fire drills.</div>
                  ) : (
                    <ol className="divide-y divide-zinc-800/70">
                      {g.items.map((it, i) => (
                        <RunSheetItem
                          key={it.id}
                          item={it}
                          index={i}
                          isNext={g.status === 'running' && next?.id === it.id}
                          canAct={canEdit && g.status === 'running' && !busy}
                          onRun={() => runNext.mutate(it.id)}
                          onSkip={() => skip.mutate(it.id)}
                        />
                      ))}
                    </ol>
                  )}
                </SectionCard>
                {(closed || g.report?.summary !== undefined) && <ReportCard g={g} canEdit={canEdit} />}
                <TimelineCard g={g} canEdit={canEdit} />
              </div>
              <div className="flex min-w-0 flex-col gap-5">
                <ChecklistCard g={g} canEdit={canEdit && !closed} />
                <SectionCard title="People" icon={<Users />}>
                  <ul className="flex flex-col gap-1.5 text-[13px]">
                    {g.facilitatorName && (
                      <li className="flex items-center justify-between">
                        <span className="text-zinc-200">{g.facilitatorName}</span>
                        <Badge tone="accent">facilitator</Badge>
                      </li>
                    )}
                    {g.people
                      .filter((p) => p.id !== g.facilitatorId)
                      .map((p) => (
                        <li key={p.id} className="text-zinc-300">
                          {p.name}
                        </li>
                      ))}
                    {!g.facilitatorName && g.people.length === 0 && <li className="text-xs text-zinc-500">Nobody invited.</li>}
                  </ul>
                </SectionCard>
              </div>
            </div>
          </div>
        );
      }}
    </QueryState>
  );
}

function RunSheetItem({ item, index, isNext, canAct, onRun, onSkip }: { item: GamedayItem; index: number; isNext: boolean; canAct: boolean; onRun: () => void; onSkip: () => void }) {
  const meta = item.status ? (ITEM_META[item.status] ?? { label: item.status, tone: 'neutral' as BadgeTone }) : null;
  const href = item.runId ? (item.kind === 'experiment' ? `/chaos/runs/${item.runId}` : `/chaos/drill-runs/${item.runId}`) : item.kind === 'experiment' ? `/chaos/experiments/${item.refId}` : `/chaos/drills/${item.refId}`;
  return (
    <li className={clsx('flex items-center gap-3 px-4 py-3', isNext && 'bg-accent-500/5')}>
      <span className="tabular w-5 text-xs text-zinc-500">{index + 1}.</span>
      <span className={clsx('grid size-7 shrink-0 place-items-center rounded-md', item.kind === 'experiment' ? 'bg-accent-500/10 text-accent-300' : 'bg-rose-500/10 text-rose-300')}>
        {item.kind === 'experiment' ? <FlaskConical className="size-3.5" /> : <Siren className="size-3.5" />}
      </span>
      <div className="min-w-0 flex-1">
        <Link to={href} className="block truncate text-[13px] font-medium text-zinc-100 hover:underline">
          {item.name}
        </Link>
        <div className="text-[11px] text-zinc-500">{item.kind === 'experiment' ? 'Experiment' : 'Fire drill'}</div>
      </div>
      {meta ? (
        <Badge tone={meta.tone} className={ACTIVE.has(item.status ?? '') ? 'animate-pulse' : undefined}>
          {meta.label}
        </Badge>
      ) : isNext ? (
        <Badge tone="accent">Up next</Badge>
      ) : null}
      {isNext && canAct && (
        <div className="flex gap-1">
          <Button size="xs" variant="ghost" icon={<SkipForward />} onClick={onSkip}>
            Skip
          </Button>
          <Button size="xs" variant="primary" icon={<Play />} onClick={onRun}>
            Run
          </Button>
        </div>
      )}
    </li>
  );
}

function ChecklistCard({ g, canEdit }: { g: Gameday; canEdit: boolean }) {
  const check = useAction(({ itemId, done }: { itemId: string; done: boolean }) => chaosApi.checkItem(g.id, itemId, done), { invalidate: [['chaos', 'gameday', g.id]], silent: true });
  const done = g.checklist.filter((c) => c.done).length;
  return (
    <SectionCard
      title="Checklist"
      icon={<ClipboardCheck />}
      actions={
        <span className="tabular text-xs text-zinc-500">
          {done}/{g.checklist.length}
        </span>
      }
    >
      {g.checklist.length === 0 ? (
        <p className="text-xs text-zinc-500">No checklist.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {g.checklist.map((c) => (
            <li key={c.id}>
              <Checkbox
                checked={c.done}
                disabled={!canEdit}
                onChange={(v) => check.mutate({ itemId: c.id, done: v })}
                label={
                  <span className={clsx('text-[13px]', c.done ? 'text-zinc-500 line-through' : 'text-zinc-200')}>
                    {c.text}
                    {c.done && c.doneBy && <span className="ml-1 text-[11px] text-zinc-600 no-underline">· {c.doneBy}</span>}
                  </span>
                }
              />
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function TimelineCard({ g, canEdit }: { g: Gameday; canEdit: boolean }) {
  const [text, setText] = useState('');
  const add = useAction(() => chaosApi.addNote(g.id, text), { invalidate: [['chaos', 'gameday', g.id]], silent: true, onSuccess: () => setText('') });
  const entries = [...g.timeline].reverse();
  return (
    <SectionCard title="Timeline" icon={<MessageSquare />} description="Notes from the team and everything the runs did.">
      {canEdit && (
        <div className="mb-4 flex flex-col gap-2">
          <Textarea
            rows={2}
            value={text}
            placeholder="What are you seeing? (⌘↵ to add)"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) add.mutate();
            }}
          />
          <div className="flex justify-end">
            <Button size="sm" icon={<MessageSquare />} disabled={!text.trim()} loading={add.isPending} onClick={() => add.mutate()}>
              Add note
            </Button>
          </div>
        </div>
      )}
      {entries.length === 0 ? (
        <p className="text-xs text-zinc-500">Nothing yet.</p>
      ) : (
        <ol className="flex flex-col gap-3">
          {entries.map((n) => (
            <li key={n.id} className="flex gap-3">
              <span className={clsx('mt-0.5 grid size-6 shrink-0 place-items-center rounded-full', n.kind === 'note' ? 'bg-sky-500/10 text-sky-300' : 'bg-zinc-800 text-zinc-400')}>
                {n.kind === 'note' ? <MessageSquare className="size-3" /> : <Zap className="size-3" />}
              </span>
              <div className="min-w-0 flex-1">
                <div className={clsx('whitespace-pre-wrap text-[13px]', n.kind === 'note' ? 'text-zinc-100' : 'text-zinc-300')}>{n.text}</div>
                <div className="text-[11px] text-zinc-500">
                  {n.userName ?? 'Opsvorn'} · {formatDateTime(n.at, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </SectionCard>
  );
}

function ReportCard({ g, canEdit }: { g: Gameday; canEdit: boolean }) {
  const rep = g.report?.summary !== undefined ? { ...g.report, fired: g.report.fired ?? [], missed: g.report.missed ?? [], actionItems: g.report.actionItems ?? [] } : null;
  const [draft, setDraft] = useState({ summary: '', whatBroke: '', actionItems: [] as ActionItem[] });
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    setDraft({ summary: rep?.summary ?? '', whatBroke: rep?.whatBroke ?? '', actionItems: rep?.actionItems ?? [] });
    setDirty(false);
    // Reset only when the server rebuilds the report, not on every poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [g.id, rep?.generatedAt]);
  const edit = (patch: Partial<typeof draft>) => {
    setDraft({ ...draft, ...patch });
    setDirty(true);
  };
  const save = useAction(
    () =>
      chaosApi.updateReport(g.id, {
        summary: draft.summary,
        whatBroke: draft.whatBroke,
        actionItems: draft.actionItems.filter((a) => a.text.trim()).map((a) => ({ id: a.id, text: a.text.trim(), owner: a.owner?.trim() || undefined, done: a.done })),
      }),
    { invalidate: [['chaos', 'gameday', g.id]], success: 'Report saved', onSuccess: () => setDirty(false) },
  );
  const regen = useAction(() => chaosApi.regenerateReport(g.id), { invalidate: [['chaos', 'gameday', g.id]], success: 'Report rebuilt from the latest runs' });
  return (
    <SectionCard
      title="After-action report"
      icon={<FileText />}
      description={rep?.generatedAt ? `Built from the runs ${formatDateTime(rep.generatedAt)}. Your edits are kept when it is rebuilt.` : undefined}
      actions={
        canEdit && (
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" icon={<RefreshCw />} loading={regen.isPending} disabled={dirty} title={dirty ? 'Save your edits first' : undefined} onClick={() => regen.mutate()}>
              Rebuild
            </Button>
            <Button size="sm" variant="primary" icon={<Save />} disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>
              Save
            </Button>
          </div>
        )
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Summary">
          <Textarea rows={3} value={draft.summary} disabled={!canEdit} onChange={(e) => edit({ summary: e.target.value })} />
        </Field>
        <Field label="What broke">
          <Textarea rows={3} value={draft.whatBroke} disabled={!canEdit} onChange={(e) => edit({ whatBroke: e.target.value })} />
        </Field>
        {rep && (rep.fired.length > 0 || rep.missed.length > 0) && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3">
              <div className="mb-1.5 text-xs font-medium text-emerald-300">Alerts that fired ({rep.fired.length})</div>
              <ul className="flex list-disc flex-col gap-1 pl-4 text-xs text-zinc-300">
                {rep.fired.map((f, i) => (
                  <li key={i}>{f}</li>
                ))}
                {rep.fired.length === 0 && <li className="list-none text-zinc-500">None.</li>}
              </ul>
            </div>
            <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-3">
              <div className="mb-1.5 text-xs font-medium text-rose-300">Detection gaps ({rep.missed.length})</div>
              <ul className="flex list-disc flex-col gap-1 pl-4 text-xs text-zinc-300">
                {rep.missed.map((f, i) => (
                  <li key={i}>{f}</li>
                ))}
                {rep.missed.length === 0 && <li className="list-none text-zinc-500">None. Every expected alert fired.</li>}
              </ul>
            </div>
          </div>
        )}
        <div>
          <div className="mb-2 text-[13px] font-medium text-zinc-200">Action items</div>
          <div className="flex flex-col gap-1.5">
            {draft.actionItems.map((a) => (
              <div key={a.id} className="flex items-center gap-2">
                <Checkbox
                  checked={a.done}
                  disabled={!canEdit}
                  ariaLabel="Done"
                  onChange={(done) => edit({ actionItems: draft.actionItems.map((x) => (x.id === a.id ? { ...x, done } : x)) })}
                />
                <Input
                  inputSize="sm"
                  className="flex-1"
                  value={a.text}
                  disabled={!canEdit}
                  placeholder="Add a pod-restarts alert to payments"
                  onChange={(e) => edit({ actionItems: draft.actionItems.map((x) => (x.id === a.id ? { ...x, text: e.target.value } : x)) })}
                />
                <div className="w-40 shrink-0">
                  <Input
                    inputSize="sm"
                    value={a.owner ?? ''}
                    disabled={!canEdit}
                    placeholder="Owner"
                    onChange={(e) => edit({ actionItems: draft.actionItems.map((x) => (x.id === a.id ? { ...x, owner: e.target.value } : x)) })}
                  />
                </div>
                {canEdit && (
                  <IconButton label="Remove" size="sm" onClick={() => edit({ actionItems: draft.actionItems.filter((x) => x.id !== a.id) })}>
                    <X />
                  </IconButton>
                )}
              </div>
            ))}
            {draft.actionItems.length === 0 && <p className="text-xs text-zinc-500">No action items yet.</p>}
          </div>
          {canEdit && (
            <Button className="mt-2" size="xs" variant="ghost" icon={<Plus />} onClick={() => edit({ actionItems: [...draft.actionItems, { id: newId('a'), text: '', done: false }] })}>
              Add action item
            </Button>
          )}
        </div>
        {g.runs.length + g.drillRuns.length > 0 && (
          <div>
            <div className="mb-2 text-[13px] font-medium text-zinc-200">Runs</div>
            <Table>
              <THead>
                <TH>Run</TH>
                <TH>Result</TH>
                <TH>Started</TH>
              </THead>
              <tbody>
                {g.runs.map((r) => (
                  <TR key={r.id}>
                    <TD>
                      <Link to={`/chaos/runs/${r.id}`} className="text-[13px] text-zinc-200 hover:underline">
                        {r.name}
                      </Link>
                    </TD>
                    <TD>
                      <Badge tone={r.verdict === 'held' ? 'emerald' : r.verdict === 'failed' ? 'rose' : r.status === 'halted' ? 'amber' : 'neutral'}>{r.verdict ?? r.status}</Badge>
                    </TD>
                    <TD className="text-xs text-zinc-400">{formatDateTime(r.startedAt ?? r.createdAt)}</TD>
                  </TR>
                ))}
                {g.drillRuns.map((r) => (
                  <TR key={r.id}>
                    <TD>
                      <Link to={`/chaos/drill-runs/${r.id}`} className="text-[13px] text-zinc-200 hover:underline">
                        {(g.items.find((i) => i.runId === r.id) ?? g.items.find((i) => i.kind === 'drill' && i.refId === r.drillId))?.name ?? 'Fire drill'}
                      </Link>
                    </TD>
                    <TD>
                      <Badge tone={r.resolution === 'acknowledged' ? 'emerald' : r.resolution === 'timed_out' ? 'rose' : 'neutral'}>{r.resolution ?? r.status}</Badge>
                    </TD>
                    <TD className="text-xs text-zinc-400">{formatDateTime(r.startedAt)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </div>
    </SectionCard>
  );
}
