import clsx from 'clsx';
import { CalendarClock, ChevronRight, ClipboardList, Ellipsis, ListChecks, Pencil, Plus, Repeat, Trash2, UserPlus } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import type { IncidentDetail, IncidentTask } from '@shared/incidents';
import { ErrorState, LoadingState } from '../../components/data';
import { Checkbox, Field, Input, Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Button, Card, IconButton } from '../../components/ui';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, formatDateTime, pluralize } from '../../lib/format';
import { useAction, useUsers } from '../../lib/hooks';
import { incidentsApi, INCIDENT_INVALIDATE, useTasks, type TaskInput } from './api';
import { UserChip, UserPicker } from './common';
import { Markdown, MarkdownEditor } from './markdown';

// ------------------------------------------------------------------ due dates (shared with the follow-ups page)

/** A task due on a day is due at the end of that day, local time. */
export function dueFromInput(v: string): string | null {
  if (!v) return null;
  const d = new Date(`${v}T23:59:59`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function dueToInput(v: string | null): string {
  if (!v) return '';
  const d = new Date(v);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function DueChip({ task, className }: { task: Pick<IncidentTask, 'dueAt' | 'done'>; className?: string }) {
  if (!task.dueAt) return null;
  const due = new Date(task.dueAt);
  const days = Math.round((startOfDay(due) - startOfDay(new Date())) / 86_400_000);
  const overdue = !task.done && due.getTime() < Date.now();
  const soon = !task.done && !overdue && days <= 2;
  const label = days === 0 ? 'Due today' : days === 1 ? 'Due tomorrow' : days === -1 ? 'Due yesterday' : `Due ${formatDate(task.dueAt)}`;
  return (
    <span
      title={formatDateTime(task.dueAt, { year: 'numeric' })}
      className={clsx(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] font-medium whitespace-nowrap ring-1 ring-inset',
        overdue ? 'bg-rose-500/10 text-rose-300 ring-rose-500/25' : soon ? 'bg-amber-500/10 text-amber-300 ring-amber-500/20' : 'bg-zinc-800/60 text-zinc-400 ring-zinc-700/50',
        className,
      )}
    >
      <CalendarClock className="size-3" />
      {overdue ? `Overdue · ${days === -1 ? 'yesterday' : days === 0 ? 'today' : formatDate(task.dueAt)}` : label}
    </span>
  );
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// ------------------------------------------------------------------ tab

export default function TasksTab({ incident: i, canEdit }: { incident: IncidentDetail; canEdit: boolean }) {
  const tasks = useTasks(i.key);
  const list = tasks.data ?? [];
  const response = list.filter((t) => !t.followUp);
  const followUps = list.filter((t) => t.followUp);
  if (tasks.isLoading) return <LoadingState label="Loading tasks" />;
  if (tasks.error) return <ErrorState error={tasks.error} onRetry={() => tasks.refetch()} />;
  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
      <TaskSection
        incident={i}
        canEdit={canEdit}
        followUp={false}
        tasks={response}
        title="Response tasks"
        icon={<ListChecks />}
        description="What needs doing right now to mitigate and resolve."
        empty="No tasks yet. Split the work so everyone knows who's doing what."
      />
      <TaskSection
        incident={i}
        canEdit={canEdit}
        followUp
        tasks={followUps}
        title="Follow-ups"
        icon={<ClipboardList />}
        description="Action items to prevent a repeat. They're tracked across incidents and listed in the postmortem."
        empty={i.state === 'resolved' ? 'What should change so this does not happen again? Capture it here.' : 'Capture improvements as you spot them; they stay open after the incident is resolved.'}
      />
    </div>
  );
}

function TaskSection({
  incident: i,
  canEdit,
  followUp,
  tasks,
  title,
  icon,
  description,
  empty,
}: {
  incident: IncidentDetail;
  canEdit: boolean;
  followUp: boolean;
  tasks: IncidentTask[];
  title: string;
  icon: ReactNode;
  description: string;
  empty: string;
}) {
  const [showDone, setShowDone] = useState(false);
  const { open, done } = useMemo(() => {
    const due = (t: IncidentTask) => (t.dueAt ? new Date(t.dueAt).getTime() : Number.POSITIVE_INFINITY);
    return {
      open: tasks.filter((t) => !t.done).sort((a, b) => due(a) - due(b) || a.createdAt.localeCompare(b.createdAt)),
      done: tasks.filter((t) => t.done).sort((a, b) => (b.doneAt ?? '').localeCompare(a.doneAt ?? '')),
    };
  }, [tasks]);
  const pct = tasks.length ? Math.round((done.length / tasks.length) * 100) : 0;
  return (
    <Card className="flex flex-col">
      <div className="flex items-start gap-3 border-b border-zinc-800/70 px-4 py-3">
        <span className="mt-0.5 text-zinc-500 [&_svg]:size-4">{icon}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
            {tasks.length > 0 && (
              <span className="tabular text-xs text-zinc-500">
                {done.length}/{tasks.length} done
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">{description}</p>
          {tasks.length > 0 && (
            <div className="mt-2 h-1 overflow-hidden rounded-full bg-zinc-800" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${title} progress`}>
              <div className="h-full rounded-full bg-emerald-500/80 transition-all" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      </div>
      {canEdit && <AddTask incident={i} followUp={followUp} />}
      {open.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {open.map((t) => (
            <TaskRow key={t.id} incident={i} task={t} canEdit={canEdit} />
          ))}
        </ul>
      ) : (
        <p className="px-4 py-5 text-[13px] text-zinc-500">{tasks.length ? 'All done. Nice work.' : empty}</p>
      )}
      {done.length > 0 && (
        <div className="border-t border-zinc-800/70">
          <button
            type="button"
            onClick={() => setShowDone(!showDone)}
            aria-expanded={showDone}
            className="flex w-full cursor-pointer items-center gap-1.5 px-4 py-2 text-xs text-zinc-500 transition-colors hover:text-zinc-300"
          >
            <ChevronRight className={clsx('size-3.5 transition-transform', showDone && 'rotate-90')} />
            {pluralize(done.length, 'completed task', 'completed tasks')}
          </button>
          {showDone && (
            <ul className="divide-y divide-zinc-800/60 border-t border-zinc-800/60">
              {done.map((t) => (
                <TaskRow key={t.id} incident={i} task={t} canEdit={canEdit} />
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

function AddTask({ incident: i, followUp }: { incident: IncidentDetail; followUp: boolean }) {
  const [title, setTitle] = useState('');
  const [assigneeId, setAssigneeId] = useState<string | null>(null);
  const [due, setDue] = useState('');
  const add = useAction((body: TaskInput) => incidentsApi.createTask(i.key, body), {
    invalidate: INCIDENT_INVALIDATE,
    success: followUp ? 'Follow-up added' : 'Task added',
    onSuccess: () => {
      setTitle('');
      setAssigneeId(null);
      setDue('');
    },
  });
  const submit = () => title.trim() && !add.isPending && add.mutate({ title: title.trim(), followUp, assigneeId, dueAt: dueFromInput(due) });
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
      <div className="relative min-w-48 flex-1">
        <Plus className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-zinc-500" />
        <Input
          inputSize="sm"
          className="pl-8"
          maxLength={300}
          placeholder={followUp ? 'Add a follow-up…' : 'Add a task…'}
          aria-label={followUp ? 'New follow-up' : 'New task'}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submit()}
        />
      </div>
      <AssigneeButton userId={assigneeId} onChange={setAssigneeId} compact />
      <div className="w-36 shrink-0">
        <Input type="date" inputSize="sm" aria-label="Due date" title="Due date" value={due} onChange={(e) => setDue(e.target.value)} />
      </div>
      <Button size="sm" variant="secondary" loading={add.isPending} disabled={!title.trim()} onClick={submit}>
        Add
      </Button>
    </div>
  );
}

/** Picks an assignee; shows the user when set. Works with a bare user id (for new tasks). */
export function AssigneeButton({ userId, user, onChange, compact }: { userId: string | null; user?: IncidentTask['assignee']; onChange: (id: string | null) => void; compact?: boolean }) {
  return (
    <UserPicker
      title="Assignee"
      value={userId}
      noneLabel="Unassign"
      align="right"
      onChange={onChange}
      trigger={({ toggle }) => (
        <button
          type="button"
          onClick={toggle}
          title="Assignee"
          className={clsx(
            'inline-flex h-7 max-w-44 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs transition-colors hover:bg-zinc-800',
            compact && 'border border-zinc-800',
          )}
        >
          {userId ? <AssigneeLabel userId={userId} user={user} /> : <UserPlus className="size-3.5 text-zinc-500" />}
          {!userId && compact && <span className="text-zinc-500">Assign</span>}
        </button>
      )}
    />
  );
}

function AssigneeLabel({ userId, user }: { userId: string; user?: IncidentTask['assignee'] }) {
  const users = useUsers();
  const found = user ?? users.data?.find((u) => u.id === userId);
  return <UserChip user={found ? { id: found.id, name: found.name, email: found.email } : null} fallback="…" className="text-xs" />;
}

function TaskRow({ incident: i, task: t, canEdit }: { incident: IncidentDetail; task: IncidentTask; canEdit: boolean }) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const update = useAction((body: Partial<TaskInput>) => incidentsApi.updateTask(i.key, t.id, body), { invalidate: INCIDENT_INVALIDATE });
  const remove = useAction(() => incidentsApi.deleteTask(i.key, t.id), { invalidate: INCIDENT_INVALIDATE, success: 'Task deleted' });
  const pendingDone = update.isPending && update.variables?.done !== undefined ? update.variables.done : t.done;
  if (editing) return <EditTask incident={i} task={t} onDone={() => setEditing(false)} />;
  return (
    <li className="group flex items-start gap-3 px-4 py-2.5">
      <Checkbox className="mt-0.5" checked={pendingDone} disabled={!canEdit} onChange={(done) => update.mutate({ done })} ariaLabel={t.done ? `Reopen "${t.title}"` : `Complete "${t.title}"`} />
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => (t.description ? setExpanded(!expanded) : canEdit && setEditing(true))}
          className={clsx('block max-w-full cursor-pointer text-left text-[13px] break-words', pendingDone ? 'text-zinc-500 line-through' : 'text-zinc-100')}
        >
          {t.title}
        </button>
        {t.description && (expanded ? <Markdown source={t.description} className="mt-1.5" /> : <p className="mt-0.5 truncate text-xs text-zinc-500">{t.description}</p>)}
        {t.done && t.doneAt && (
          <p className="mt-0.5 text-[11px] text-zinc-600">
            Completed {t.doneBy ? `by ${t.doneBy.name} ` : ''}
            {formatDateTime(t.doneAt)}
          </p>
        )}
        {t.dueAt && (
          <div className="mt-1 sm:hidden">
            <DueChip task={t} />
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <span className="hidden sm:inline-flex">
          <DueChip task={t} />
        </span>
        {canEdit ? (
          <AssigneeButton userId={t.assignee?.id ?? null} user={t.assignee} onChange={(assigneeId) => update.mutate({ assigneeId })} />
        ) : (
          t.assignee && <UserChip user={t.assignee} className="text-xs" />
        )}
        {canEdit && (
          <Menu
            width="w-48"
            trigger={({ toggle }) => (
              <IconButton label="Task actions" size="sm" onClick={toggle}>
                <Ellipsis />
              </IconButton>
            )}
            items={[
              { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(true) },
              { label: t.followUp ? 'Move to response tasks' : 'Make it a follow-up', icon: <Repeat />, onClick: () => update.mutate({ followUp: !t.followUp }) },
              'divider',
              {
                label: 'Delete',
                icon: <Trash2 />,
                danger: true,
                onClick: async () => {
                  if (await confirmDialog({ title: 'Delete this task?', message: `"${t.title}" is removed from the incident.`, confirmLabel: 'Delete', danger: true })) remove.mutate();
                },
              },
            ]}
          />
        )}
      </div>
    </li>
  );
}

function EditTask({ incident: i, task: t, onDone }: { incident: IncidentDetail; task: IncidentTask; onDone: () => void }) {
  const [form, setForm] = useState({ title: t.title, description: t.description, due: dueToInput(t.dueAt), followUp: t.followUp });
  const save = useAction(
    () => incidentsApi.updateTask(i.key, t.id, { title: form.title.trim(), description: form.description, dueAt: dueFromInput(form.due), followUp: form.followUp }),
    { invalidate: INCIDENT_INVALIDATE, success: 'Task saved', onSuccess: onDone },
  );
  const valid = Boolean(form.title.trim());
  return (
    <li className="flex flex-col gap-3 bg-zinc-900/40 px-4 py-3">
      <Input
        inputSize="sm"
        autoFocus
        maxLength={300}
        value={form.title}
        aria-label="Title"
        onChange={(e) => setForm({ ...form, title: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && valid) save.mutate();
          if (e.key === 'Escape') onDone();
        }}
      />
      <MarkdownEditor value={form.description} onChange={(description) => setForm({ ...form, description })} rows={3} placeholder="Details, context, links… (optional)" onSubmit={() => valid && save.mutate()} />
      <div className="flex flex-wrap items-end gap-4">
        <Field label="Due">
          <Input type="date" inputSize="sm" value={form.due} onChange={(e) => setForm({ ...form, due: e.target.value })} />
        </Field>
        <Toggle size="sm" checked={form.followUp} onChange={(followUp) => setForm({ ...form, followUp })} label="Follow-up" />
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>
            Save
          </Button>
        </div>
      </div>
    </li>
  );
}
