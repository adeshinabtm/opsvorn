import { clsx } from 'clsx';
import { CalendarClock, CircleStop, EllipsisVertical, Pencil, Play, Plus, Repeat, Trash2, Wrench, Zap } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { api, type MaintenanceInput } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDuration, formatInZone, fromZonedInput, relativeTime, timezones, toZonedInput } from '../../lib/format';
import { useAction, useDocumentTitle, useMaintenance, useMonitors } from '../../lib/hooks';
import type { MaintenanceStrategy, MaintenanceWindow } from '../../lib/types';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, Textarea, Toggle, type MultiOption } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { StatusDot } from '../../components/status';
import { Badge, Button, Card, IconButton } from '../../components/ui';

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Plain-English description for common 5-field cron expressions; falls back to the expression itself. */
function describeCron(expr: string | null): string {
  if (!expr) return '—';
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  const num = (s: string) => /^\d+$/.test(s);
  if (mon !== '*') return expr;
  if (num(min) && hour === '*' && dom === '*' && dow === '*') return `Hourly at :${min.padStart(2, '0')}`;
  if (!num(min) || !num(hour)) return expr;
  const time = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
  if (dom === '*' && dow === '*') return `Daily at ${time}`;
  if (dom === '*') {
    if (dow === '1-5') return `Weekdays at ${time}`;
    if (dow === '0,6' || dow === '6,0' || dow === '6-7') return `Weekends at ${time}`;
    const days = dow.split(',').map((d) => (num(d) ? DOW[Number(d) % 7] : null));
    if (days.every(Boolean)) return `${days.map((d) => `${d}s`).join(', ')} at ${time}`;
    return expr;
  }
  if (num(dom) && dow === '*') return `Monthly on day ${dom} at ${time}`;
  return expr;
}

const CRON_PRESETS = [
  { label: 'Daily 02:00', cron: '0 2 * * *' },
  { label: 'Sundays 02:00', cron: '0 2 * * 0' },
  { label: 'Weekdays 22:00', cron: '0 22 * * 1-5' },
  { label: '1st of month 03:00', cron: '0 3 1 * *' },
];
const DURATION_PRESETS = [30, 60, 120, 240, 480];

type Phase = 'in_progress' | 'upcoming' | 'inactive';

function phaseOf(w: MaintenanceWindow): Phase {
  if (w.inEffect) return 'in_progress';
  if (w.active && w.nextStart) return 'upcoming';
  return 'inactive';
}

function scheduleText(w: MaintenanceWindow): string {
  const tz = w.timezone || 'UTC';
  if (w.strategy === 'manual') return w.endsAt ? `Manual · until ${formatInZone(w.endsAt, tz)}` : 'Manual · until ended';
  if (w.strategy === 'once') {
    if (!w.startsAt || !w.endsAt) return 'One-time';
    const secs = (new Date(w.endsAt).getTime() - new Date(w.startsAt).getTime()) / 1000;
    return `${formatInZone(w.startsAt, tz)} · ${formatDuration(secs)}`;
  }
  return `${describeCron(w.cron)} · ${formatDuration((w.durationMinutes ?? 0) * 60)}`;
}

function PhaseBadge({ w }: { w: MaintenanceWindow }) {
  const p = phaseOf(w);
  if (p === 'in_progress')
    return (
      <div>
        <Badge tone="sky" icon={<span className="size-1.5 animate-pulse rounded-full bg-sky-400" />}>
          In progress
        </Badge>
        <div className="mt-0.5 text-[11px] text-zinc-500">{w.activeUntil ? `ends ${relativeTime(w.activeUntil)}` : 'until ended manually'}</div>
      </div>
    );
  if (p === 'upcoming')
    return (
      <div>
        <Badge tone="accent">Scheduled</Badge>
        <div className="mt-0.5 text-[11px] text-zinc-500">starts {relativeTime(w.nextStart)}</div>
      </div>
    );
  return <Badge tone="slate">{w.active ? 'Ended' : 'Paused'}</Badge>;
}

function toInput(w: MaintenanceWindow, patch: Partial<MaintenanceInput> = {}): MaintenanceInput {
  return {
    title: w.title,
    description: w.description,
    monitorIds: w.monitorIds,
    strategy: w.strategy,
    startsAt: w.startsAt,
    endsAt: w.endsAt,
    cron: w.cron,
    durationMinutes: w.durationMinutes,
    timezone: w.timezone || 'UTC',
    active: w.active,
    ...patch,
  };
}

/* ------------------------------------------------------------------ */
/* Create / edit                                                       */
/* ------------------------------------------------------------------ */

function nowInZone(tz: string, addMinutes = 0): string {
  return toZonedInput(new Date(Date.now() + addMinutes * 60_000).toISOString(), tz);
}
function roundedStart(tz: string): string {
  const d = new Date(Date.now() + 60 * 60_000);
  d.setMinutes(0, 0, 0);
  return toZonedInput(d.toISOString(), tz);
}
function addMinutesToInput(v: string, tz: string, minutes: number): string {
  const iso = fromZonedInput(v, tz);
  if (!iso) return v;
  return toZonedInput(new Date(new Date(iso).getTime() + minutes * 60_000).toISOString(), tz);
}

function MaintenanceModal({ open, onClose, window: w }: { open: boolean; onClose: () => void; window?: MaintenanceWindow }) {
  const monitors = useMonitors();
  const zones = useMemo(() => timezones(), []);
  const initialTz = w?.timezone || browserTimezone();
  const [title, setTitle] = useState(w?.title ?? '');
  const [description, setDescription] = useState(w?.description ?? '');
  const [strategy, setStrategy] = useState<MaintenanceStrategy>(w?.strategy ?? 'once');
  const [timezone, setTimezone] = useState(initialTz);
  const [startsAt, setStartsAt] = useState(() => (w ? toZonedInput(w.startsAt, initialTz) : roundedStart(initialTz)));
  const [endsAt, setEndsAt] = useState(() => (w ? toZonedInput(w.endsAt, initialTz) : addMinutesToInput(roundedStart(initialTz), initialTz, 60)));
  const [cron, setCron] = useState(w?.cron ?? '0 2 * * 0');
  const [durationMinutes, setDurationMinutes] = useState<number | null>(w?.durationMinutes ?? 60);
  const [scope, setScope] = useState<'all' | 'selected'>(w && !w.monitorIds.length ? 'all' : 'selected');
  const [monitorIds, setMonitorIds] = useState<string[]>(w?.monitorIds ?? []);
  const [active, setActive] = useState(w?.active ?? true);
  const [showErrors, setShowErrors] = useState(false);

  const options: MultiOption[] = useMemo(
    () => (monitors.data ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.type, icon: <StatusDot status={m.enabled ? m.status : 'paused'} /> })),
    [monitors.data],
  );

  const changeTz = (tz: string) => {
    // Keep the same instants when switching zones.
    const s = fromZonedInput(startsAt, timezone);
    const e = fromZonedInput(endsAt, timezone);
    setTimezone(tz);
    if (s) setStartsAt(toZonedInput(s, tz));
    if (e) setEndsAt(toZonedInput(e, tz));
  };

  const startIso = startsAt ? fromZonedInput(startsAt, timezone) : null;
  const endIso = endsAt ? fromZonedInput(endsAt, timezone) : null;
  const errors = {
    title: title.trim() ? null : 'Title is required',
    start: strategy === 'once' && !startIso ? 'Pick a start time' : null,
    end:
      strategy === 'once' && !endIso
        ? 'Pick an end time'
        : startIso && endIso && new Date(endIso) <= new Date(startIso) && strategy !== 'manual'
          ? 'End must be after start'
          : strategy === 'manual' && endIso && new Date(endIso) <= new Date()
            ? 'Auto-end must be in the future'
            : null,
    cron: strategy === 'recurring' && cron.trim().split(/\s+/).length < 5 ? 'Enter a cron expression like "0 2 * * 0"' : null,
    duration: strategy === 'recurring' && (!durationMinutes || durationMinutes < 1 || durationMinutes > 10080) ? 'Duration must be 1–10080 minutes' : null,
    monitors: scope === 'selected' && !monitorIds.length ? 'Pick at least one monitor, or choose “All monitors”' : null,
  };
  const valid = Object.values(errors).every((e) => !e);

  const save = useAction(
    (): Promise<MaintenanceWindow> => {
      const body: MaintenanceInput = {
        title: title.trim(),
        description,
        strategy,
        timezone,
        active,
        monitorIds: scope === 'all' ? [] : monitorIds,
        startsAt: strategy === 'manual' ? null : startIso,
        endsAt: endIso,
        cron: strategy === 'recurring' ? cron.trim() : null,
        durationMinutes: strategy === 'recurring' ? durationMinutes : null,
      };
      return w ? api.updateMaintenance(w.id, body) : api.createMaintenance(body);
    },
    {
      invalidate: ['maintenance', 'monitors', 'monitor', 'overview', 'status-page', 'public-status'],
      success: w ? 'Maintenance window updated' : 'Maintenance window scheduled',
      onSuccess: onClose,
    },
  );
  const submit = () => {
    setShowErrors(true);
    if (valid) save.mutate();
  };

  const switchStrategy = (s: MaintenanceStrategy) => {
    setStrategy(s);
    if (s === 'manual') setEndsAt('');
    if (s === 'recurring') {
      setStartsAt('');
      setEndsAt('');
    }
    if (s === 'once' && !startsAt) {
      const st = roundedStart(timezone);
      setStartsAt(st);
      setEndsAt(addMinutesToInput(st, timezone, 60));
    }
  };

  const chip = (selected: boolean) =>
    clsx(
      'rounded-md px-1.5 py-0.5 text-[11px] tabular transition-colors',
      selected ? 'bg-accent-500/20 text-accent-200 ring-1 ring-accent-500/40' : 'bg-zinc-800/70 text-zinc-400 hover:text-zinc-200',
    );
  const currentDuration = startIso && endIso ? Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 60_000) : null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Wrench />}
      title={w ? 'Edit maintenance window' : 'Schedule maintenance'}
      description="Affected monitors keep running checks, but failures don't open alerts and status pages show maintenance."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            {w ? 'Save' : strategy === 'manual' ? 'Start maintenance' : 'Schedule'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Title" required htmlFor="mw-title" error={showErrors ? errors.title : undefined}>
          <Input id="mw-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Database upgrade" maxLength={200} />
        </Field>
        <Field label="Description" htmlFor="mw-desc" hint="Shown on public status pages that include affected monitors.">
          <Textarea id="mw-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={5000} />
        </Field>

        <div>
          <SegmentedControl<MaintenanceStrategy>
            value={strategy}
            onChange={switchStrategy}
            options={[
              { value: 'once', label: 'One-time', icon: <CalendarClock /> },
              { value: 'recurring', label: 'Recurring', icon: <Repeat /> },
              { value: 'manual', label: 'Start now', icon: <Zap /> },
            ]}
          />
          <p className="mt-1.5 text-xs text-zinc-500">
            {strategy === 'once' && 'A single window with a fixed start and end.'}
            {strategy === 'recurring' && 'Repeats on a cron schedule, e.g. a weekly patch window.'}
            {strategy === 'manual' && 'Takes effect immediately and lasts until you end it (or until the optional auto-end).'}
          </p>
        </div>

        {strategy !== 'manual' && (
          <Field label="Time zone" htmlFor="mw-tz">
            <Select id="mw-tz" value={timezone} onChange={(e) => changeTz(e.target.value)} options={zones.map((z) => ({ value: z, label: z }))} />
          </Field>
        )}

        {strategy === 'once' && (
          <FormGrid cols={2}>
            <Field
              label="Starts"
              required
              htmlFor="mw-start"
              error={showErrors ? errors.start : undefined}
              aside={
                <button type="button" className="text-[11px] text-accent-300 hover:text-accent-200" onClick={() => {
                  const s = nowInZone(timezone);
                  setStartsAt(s);
                  if (currentDuration && currentDuration > 0) setEndsAt(addMinutesToInput(s, timezone, currentDuration));
                }}>
                  Now
                </button>
              }
            >
              <Input id="mw-start" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
            </Field>
            <Field label="Ends" required htmlFor="mw-end" error={showErrors ? errors.end : undefined}>
              <Input id="mw-end" type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
              <div className="mt-1.5 flex flex-wrap gap-1">
                {DURATION_PRESETS.map((m) => (
                  <button key={m} type="button" className={chip(currentDuration === m)} onClick={() => startsAt && setEndsAt(addMinutesToInput(startsAt, timezone, m))}>
                    {formatDuration(m * 60)}
                  </button>
                ))}
              </div>
            </Field>
          </FormGrid>
        )}

        {strategy === 'recurring' && (
          <>
            <FormGrid cols={2}>
              <Field label="Cron schedule" required htmlFor="mw-cron" error={showErrors ? errors.cron : undefined} hint={describeCron(cron)}>
                <Input id="mw-cron" mono value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 2 * * 0" />
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {CRON_PRESETS.map((p) => (
                    <button key={p.cron} type="button" className={chip(cron.trim() === p.cron)} onClick={() => setCron(p.cron)}>
                      {p.label}
                    </button>
                  ))}
                </div>
              </Field>
              <Field label="Duration" required htmlFor="mw-dur" error={showErrors ? errors.duration : undefined}>
                <NumberInput id="mw-dur" value={durationMinutes} onChange={setDurationMinutes} min={1} max={10080} step={5} suffix="min" />
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {DURATION_PRESETS.map((m) => (
                    <button key={m} type="button" className={chip(durationMinutes === m)} onClick={() => setDurationMinutes(m)}>
                      {formatDuration(m * 60)}
                    </button>
                  ))}
                </div>
              </Field>
            </FormGrid>
            <FormGrid cols={2}>
              <Field label="Effective from" htmlFor="mw-rstart" hint="Optional">
                <Input id="mw-rstart" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
              </Field>
              <Field label="Effective until" htmlFor="mw-rend" hint="Optional" error={showErrors ? errors.end : undefined}>
                <Input id="mw-rend" type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
              </Field>
            </FormGrid>
          </>
        )}

        {strategy === 'manual' && (
          <Field label="Auto-end" htmlFor="mw-autoend" hint={`Optional · ${timezone}`} error={showErrors ? errors.end : undefined}>
            <Input id="mw-autoend" type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
            <div className="mt-1.5 flex flex-wrap gap-1">
              {DURATION_PRESETS.map((m) => (
                <button key={m} type="button" className={chip(false)} onClick={() => setEndsAt(nowInZone(timezone, m))}>
                  in {formatDuration(m * 60)}
                </button>
              ))}
              {endsAt && (
                <button type="button" className={chip(false)} onClick={() => setEndsAt('')}>
                  No auto-end
                </button>
              )}
            </div>
          </Field>
        )}

        <Field label="Affected monitors" error={showErrors ? errors.monitors : undefined}>
          <SegmentedControl<'all' | 'selected'>
            size="sm"
            value={scope}
            onChange={setScope}
            options={[
              { value: 'selected', label: 'Selected monitors' },
              { value: 'all', label: 'All monitors' },
            ]}
          />
          {scope === 'selected' ? (
            <div className="mt-2">
              <MultiSelect options={options} value={monitorIds} onChange={setMonitorIds} placeholder="Choose monitors…" emptyText="No monitors yet" />
            </div>
          ) : (
            <p className="mt-2 text-xs text-amber-300/90">Every monitor — including ones created later — is silenced while this window is in effect.</p>
          )}
        </Field>

        {w && <Toggle checked={active} onChange={setActive} label="Enabled" description="Disabled windows never take effect." />}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

function WindowRow({ w, monitorName, canEdit, onEdit }: { w: MaintenanceWindow; monitorName: Map<string, string>; canEdit: boolean; onEdit: () => void }) {
  const end = useAction(() => api.endMaintenance(w.id), {
    invalidate: ['maintenance', 'monitors', 'monitor', 'overview', 'status-page', 'public-status'],
    success: w.strategy === 'recurring' ? 'Maintenance ended and schedule paused' : 'Maintenance ended',
  });
  const toggle = useAction(() => api.updateMaintenance(w.id, toInput(w, { active: !w.active })), {
    invalidate: ['maintenance', 'monitors', 'overview'],
    success: w.active ? 'Maintenance window paused' : 'Maintenance window resumed',
  });
  const remove = useAction(() => api.deleteMaintenance(w.id), {
    invalidate: ['maintenance', 'monitors', 'monitor', 'overview', 'status-page', 'public-status'],
    success: 'Maintenance window deleted',
  });
  const names = w.monitorIds.map((id) => ({ id, name: monitorName.get(id) ?? 'Deleted monitor' }));
  const strategyIcon = w.strategy === 'recurring' ? <Repeat /> : w.strategy === 'manual' ? <Zap /> : <CalendarClock />;

  return (
    <li className={clsx('flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center', w.inEffect && 'bg-sky-500/[0.04]')}>
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span
          className={clsx(
            'mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg ring-1 [&_svg]:size-4',
            w.inEffect ? 'bg-sky-500/10 text-sky-300 ring-sky-500/30' : 'bg-zinc-800/60 text-zinc-400 ring-zinc-700/60',
          )}
        >
          {strategyIcon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-[13px] font-medium text-zinc-100">{w.title}</span>
          </div>
          <div className="mt-0.5 text-xs text-zinc-400">
            {scheduleText(w)}
            {w.strategy !== 'manual' && w.timezone && <span className="text-zinc-600"> · {w.timezone}</span>}
          </div>
          {w.description && <div className="mt-0.5 line-clamp-1 text-xs text-zinc-500">{w.description}</div>}
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {!names.length ? (
              <Badge tone="amber">All monitors</Badge>
            ) : (
              <>
                {names.slice(0, 4).map((m) => (
                  <Link key={m.id} to={`/monitors/${m.id}`} className="rounded-md bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-700/70">
                    {m.name}
                  </Link>
                ))}
                {names.length > 4 && <span className="text-[11px] text-zinc-500">+{names.length - 4} more</span>}
              </>
            )}
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-3 pl-11 sm:pl-0">
        <div className="w-36">
          <PhaseBadge w={w} />
        </div>
        {canEdit && (
          <div className="flex items-center gap-1">
            {w.inEffect && (
              <Button
                size="sm"
                icon={<CircleStop />}
                loading={end.isPending}
                onClick={async () => {
                  if (
                    await confirmDialog({
                      title: 'End maintenance now?',
                      message:
                        w.strategy === 'recurring'
                          ? 'This ends the current occurrence and pauses the recurring schedule. Resume it any time.'
                          : 'Monitors return to normal alerting immediately.',
                      confirmLabel: 'End now',
                    })
                  )
                    end.mutate();
                }}
              >
                End now
              </Button>
            )}
            <Menu
              items={[
                { label: 'Edit', icon: <Pencil />, onClick: onEdit },
                ...(w.strategy === 'recurring' || !w.active
                  ? [{ label: w.active ? 'Pause schedule' : 'Resume', icon: w.active ? <CircleStop /> : <Play />, onClick: () => toggle.mutate() }]
                  : []),
                'divider' as const,
                {
                  label: 'Delete',
                  icon: <Trash2 />,
                  danger: true,
                  onClick: async () => {
                    if (await confirmDialog({ title: `Delete “${w.title}”?`, message: 'This cannot be undone.', confirmLabel: 'Delete', danger: true })) remove.mutate();
                  },
                },
              ]}
              trigger={({ toggle: t }) => (
                <IconButton label="Actions" onClick={t}>
                  <EllipsisVertical />
                </IconButton>
              )}
            />
          </div>
        )}
      </div>
    </li>
  );
}

type Filter = 'all' | Phase;

export default function Maintenance() {
  useDocumentTitle('Maintenance');
  const canEdit = useCan('responder');
  const q = useMaintenance();
  const monitors = useMonitors();
  const [editing, setEditing] = useState<MaintenanceWindow | 'new' | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const monitorName = useMemo(() => new Map((monitors.data ?? []).map((m) => [m.id, m.name])), [monitors.data]);

  const sorted = useMemo(() => {
    const order: Record<Phase, number> = { in_progress: 0, upcoming: 1, inactive: 2 };
    return [...(q.data ?? [])].sort((a, b) => {
      const d = order[phaseOf(a)] - order[phaseOf(b)];
      if (d) return d;
      if (a.nextStart && b.nextStart) return a.nextStart.localeCompare(b.nextStart);
      return b.createdAt.localeCompare(a.createdAt);
    });
  }, [q.data]);
  const counts = useMemo(() => {
    const c: Record<Phase, number> = { in_progress: 0, upcoming: 0, inactive: 0 };
    for (const w of q.data ?? []) c[phaseOf(w)]++;
    return c;
  }, [q.data]);
  const list = sorted.filter((w) => filter === 'all' || phaseOf(w) === filter);

  const create = canEdit && (
    <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
      Schedule maintenance
    </Button>
  );

  return (
    <>
      <PageHeader title="Maintenance windows" description="Silence alerts and show planned work on status pages while you ship changes." actions={create} />
      {editing && <MaintenanceModal open window={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}

      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data?.length ? (
        <Card>
          <EmptyState
            icon={<Wrench />}
            title="No maintenance windows"
            description="Schedule one-time or recurring windows so planned work doesn't page anyone, or start one right now."
            action={create}
          />
        </Card>
      ) : (
        <>
          <div className="mb-3">
            <SegmentedControl<Filter>
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: 'All', count: q.data.length },
                { value: 'in_progress', label: 'In progress', count: counts.in_progress },
                { value: 'upcoming', label: 'Upcoming', count: counts.upcoming },
                { value: 'inactive', label: 'Past & paused', count: counts.inactive },
              ]}
            />
          </div>
          <Card className="overflow-hidden">
            {list.length ? (
              <ul className="divide-y divide-zinc-800/70">
                {list.map((w) => (
                  <WindowRow key={w.id} w={w} monitorName={monitorName} canEdit={canEdit} onEdit={() => setEditing(w)} />
                ))}
              </ul>
            ) : (
              <EmptyState compact icon={<Wrench />} title="Nothing here" description="No maintenance windows match this filter." />
            )}
          </Card>
        </>
      )}
    </>
  );
}

