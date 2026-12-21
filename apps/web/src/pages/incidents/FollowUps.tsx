import clsx from 'clsx';
import { CalendarClock, CircleAlert, ListChecks, UserX } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { IncidentTaskWithIncident } from '@shared/incidents';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, SearchInput, SegmentedControl, Toggle } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { incidentsApi, INCIDENT_INVALIDATE, useFollowUps, type TaskInput } from './api';
import { incidentHref, SeverityChip, UserChip } from './common';
import { IncidentsHeader } from './Header';
import { AssigneeButton, DueChip } from './TasksTab';

type Status = 'open' | 'done' | 'all';
const DAY = 86_400_000;

function endOfToday() {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

/** Overdue first, then by due date, then undated (newest first); finished tasks by completion, newest first. */
function sortTasks(list: IncidentTaskWithIncident[]): IncidentTaskWithIncident[] {
  return [...list].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.done) return (b.doneAt ?? '').localeCompare(a.doneAt ?? '');
    if (a.dueAt && b.dueAt) return a.dueAt.localeCompare(b.dueAt);
    if (a.dueAt || b.dueAt) return a.dueAt ? -1 : 1;
    return b.createdAt.localeCompare(a.createdAt);
  });
}

export default function FollowUps() {
  useDocumentTitle('Incident follow-ups');
  const canEdit = useCan('responder');
  const [params, setParams] = useSearchParams();
  const status: Status = params.get('status') === 'done' || params.get('status') === 'all' ? (params.get('status') as Status) : 'open';
  const mine = params.get('mine') === '1';
  const includeResponse = params.get('all') === '1';
  const [search, setSearch] = useState('');
  const set = (key: string, value: string) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (value) n.set(key, value);
        else n.delete(key);
        return n;
      },
      { replace: true },
    );

  const q = useFollowUps({ status, assigneeId: mine ? 'me' : undefined, all: includeResponse });
  const tasks = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const list = (q.data ?? []).filter(
      (t) => !needle || t.title.toLowerCase().includes(needle) || t.incident.key.toLowerCase().includes(needle) || t.incident.title.toLowerCase().includes(needle),
    );
    return sortTasks(list);
  }, [q.data, search]);

  const stats = useMemo(() => {
    const open = (q.data ?? []).filter((t) => !t.done);
    const now = Date.now();
    const today = endOfToday();
    return {
      open: open.length,
      overdue: open.filter((t) => t.dueAt && new Date(t.dueAt).getTime() < now).length,
      week: open.filter((t) => t.dueAt && new Date(t.dueAt).getTime() >= now && new Date(t.dueAt).getTime() <= today + 6 * DAY).length,
      unassigned: open.filter((t) => !t.assignee).length,
    };
  }, [q.data]);

  return (
    <>
      <IncidentsHeader description="Follow-up work from every incident: the fixes that keep it from happening again." />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SegmentedControl<Status>
          options={[
            { value: 'open', label: 'Open' },
            { value: 'done', label: 'Done' },
            { value: 'all', label: 'All' },
          ]}
          value={status}
          onChange={(v) => set('status', v === 'open' ? '' : v)}
        />
        <SegmentedControl
          options={[
            { value: 'everyone', label: 'Everyone' },
            { value: 'mine', label: 'Assigned to me' },
          ]}
          value={mine ? 'mine' : 'everyone'}
          onChange={(v) => set('mine', v === 'mine' ? '1' : '')}
        />
        <div className="px-1">
          <Toggle size="sm" checked={includeResponse} onChange={(v) => set('all', v ? '1' : '')} label="Include response tasks" />
        </div>
        <SearchInput value={search} onChange={setSearch} placeholder="Search tasks or incidents…" className="ml-auto w-full sm:w-64" />
      </div>

      {status !== 'done' && (
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Open" value={stats.open} icon={<ListChecks />} sub={mine ? 'assigned to you' : 'across all incidents'} />
          <Stat label="Overdue" value={stats.overdue} icon={<CircleAlert />} tone={stats.overdue ? 'rose' : 'neutral'} sub={stats.overdue ? 'past their due date' : 'nothing late'} />
          <Stat label="Due within a week" value={stats.week} icon={<CalendarClock />} tone={stats.week ? 'amber' : 'neutral'} sub="including today" />
          <Stat label="Unassigned" value={stats.unassigned} icon={<UserX />} sub={stats.unassigned ? 'need an owner' : 'everything has an owner'} />
        </div>
      )}

      <Card>
        {q.isLoading ? (
          <LoadingState label="Loading follow-ups" />
        ) : q.error ? (
          <ErrorState error={q.error} onRetry={() => q.refetch()} />
        ) : tasks.length ? (
          <Table>
            <THead>
              <TH className="w-10">
                <span className="sr-only">Done</span>
              </TH>
              <TH>Task</TH>
              <TH className="hidden sm:table-cell">Incident</TH>
              <TH className="hidden sm:table-cell">Assignee</TH>
              <TH className="hidden sm:table-cell">Due</TH>
              <TH className="hidden lg:table-cell">Created</TH>
            </THead>
            <tbody>
              {tasks.map((t) => (
                <TaskRow key={t.id} task={t} canEdit={canEdit} />
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState
            icon={<ListChecks />}
            title={search ? 'No tasks match your search' : status === 'done' ? 'Nothing finished yet' : mine ? 'Nothing assigned to you' : 'No open follow-ups'}
            description={
              search
                ? 'Try another search term.'
                : status === 'open'
                  ? 'Add follow-up tasks on an incident (or from its postmortem action items) to track the work that prevents repeats.'
                  : undefined
            }
          />
        )}
      </Card>
      {q.data && q.data.length >= 200 && <p className="mt-2 text-xs text-zinc-500">Showing the first 200 tasks. Narrow the filters to see the rest.</p>}
    </>
  );
}

function TaskRow({ task: t, canEdit }: { task: IncidentTaskWithIncident; canEdit: boolean }) {
  const update = useAction((body: Partial<TaskInput>) => incidentsApi.updateTask(t.incident.key, t.id, body), { invalidate: INCIDENT_INVALIDATE });
  const done = update.isPending && update.variables?.done !== undefined ? update.variables.done : t.done;
  const incident = (
    <>
      <SeverityChip severity={t.incident.severity} />
      <span className="shrink-0 font-mono text-xs text-zinc-500 group-hover:text-zinc-300">{t.incident.key}</span>
    </>
  );
  const assignee = canEdit ? (
    <AssigneeButton userId={t.assignee?.id ?? null} user={t.assignee} onChange={(assigneeId) => update.mutate({ assigneeId })} />
  ) : (
    <UserChip user={t.assignee} className="text-xs" />
  );
  const due = done ? (
    <span className="text-xs text-zinc-500">
      Done {t.doneAt && <RelativeTime value={t.doneAt} />}
      {t.doneBy && ` by ${t.doneBy.name}`}
    </span>
  ) : t.dueAt ? (
    <DueChip task={t} />
  ) : null;
  return (
    <TR className={clsx(done && 'opacity-70')}>
      <TD className="align-top">
        <Checkbox checked={done} disabled={!canEdit} onChange={(v) => update.mutate({ done: v })} ariaLabel={done ? `Reopen "${t.title}"` : `Complete "${t.title}"`} className="mt-0.5" />
      </TD>
      <TD className="align-top sm:max-w-md sm:min-w-56">
        <p className={clsx('text-[13px] leading-snug break-words', done ? 'text-zinc-500 line-through' : 'text-zinc-100')}>
          {t.title}
          {!t.followUp && (
            <Badge tone="slate" className="ml-2 align-middle">
              Response
            </Badge>
          )}
        </p>
        {t.description && <p className="mt-0.5 line-clamp-1 text-xs text-zinc-500">{t.description.replace(/[#*`>_[\]]/g, '')}</p>}
        {/* Phones show incident, due date and assignee under the title instead of in their own columns. */}
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 sm:hidden">
          <Link to={`${incidentHref(t.incident)}?tab=tasks`} className="group flex items-center gap-1.5">
            {incident}
          </Link>
          {due}
          {assignee}
        </div>
      </TD>
      <TD className="hidden max-w-xs min-w-48 align-top sm:table-cell">
        <Link to={`${incidentHref(t.incident)}?tab=tasks`} className="group flex min-w-0 items-center gap-2">
          {incident}
          <span className="min-w-0 truncate text-[13px] text-zinc-300 group-hover:text-accent-200">{t.incident.title}</span>
        </Link>
      </TD>
      <TD className="hidden align-top whitespace-nowrap sm:table-cell">{assignee}</TD>
      <TD className="hidden align-top whitespace-nowrap sm:table-cell">{due ?? <span className="text-xs text-zinc-600">No due date</span>}</TD>
      <TD className="hidden align-top text-xs whitespace-nowrap text-zinc-500 lg:table-cell">
        <RelativeTime value={t.createdAt} />
        {t.createdBy && <p className="mt-0.5 text-zinc-600">{t.createdBy.name}</p>}
      </TD>
    </TR>
  );
}

