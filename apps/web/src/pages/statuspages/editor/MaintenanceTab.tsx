import { clsx } from 'clsx';
import { BellRing, CalendarClock, CalendarPlus, Ellipsis, EyeOff, Megaphone, Pencil, Repeat, Wrench } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState, SectionCard } from '../../../components/data';
import { Field, Input, MultiSelect, Select, Textarea, Toggle } from '../../../components/form';
import { Menu, Modal } from '../../../components/overlay';
import { Badge, Button, ButtonLink, IconButton } from '../../../components/ui';
import { confirmDialog } from '../../../lib/confirm';
import { formatDateTime, formatDuration, pluralize } from '../../../lib/format';
import { useAction } from '../../../lib/hooks';
import { spApi, usePageMaintenance, type AdminPageDetail, type AnnouncementLink, type PageMaintenance } from '../api';

const INVALIDATE = ['sp-maintenance', 'public-status'];

const REMINDERS = [
  { value: '', label: 'No reminder' },
  { value: '15', label: '15 minutes before' },
  { value: '30', label: '30 minutes before' },
  { value: '60', label: '1 hour before' },
  { value: '120', label: '2 hours before' },
  { value: '240', label: '4 hours before' },
  { value: '1440', label: '1 day before' },
  { value: '2880', label: '2 days before' },
  { value: '10080', label: '1 week before' },
];

const DEFAULT_LINK: AnnouncementLink = {
  title: '',
  description: '',
  componentIds: [],
  notifySchedule: true,
  notifyBeforeMinutes: 60,
  notifyStart: true,
  notifyEnd: true,
  notifyEveryOccurrence: false,
};

function reminderLabel(minutes: number | null): string {
  if (!minutes) return 'no reminder';
  return REMINDERS.find((r) => r.value === String(minutes))?.label.toLowerCase() ?? `${pluralize(minutes, 'minute')} before`;
}

function noticeSummary(link: AnnouncementLink, recurring: boolean): string {
  const notices = [link.notifySchedule && 'on announce', link.notifyBeforeMinutes && reminderLabel(link.notifyBeforeMinutes), link.notifyStart && 'at start', link.notifyEnd && 'at end'].filter(Boolean);
  if (!notices.length) return 'Subscribers are not notified';
  if (recurring) notices.push(link.notifyEveryOccurrence ? 'every occurrence' : 'first occurrence only');
  return notices.join(' · ');
}

function when(m: PageMaintenance): string {
  const w = m.window;
  if (m.next?.startsAt) {
    const range = m.next.endsAt ? `${formatDateTime(m.next.startsAt)} – ${formatDateTime(m.next.endsAt)}` : `from ${formatDateTime(m.next.startsAt)}`;
    return w.strategy === 'recurring' ? `Next: ${range}` : range;
  }
  if (w.strategy === 'manual') return w.active ? 'Started by hand · running now' : 'Started by hand · not running';
  if (w.strategy === 'recurring') return w.active ? `Recurring${w.durationMinutes ? ` · ${formatDuration(w.durationMinutes * 60)}` : ''} · nothing in the next year` : 'Recurring · paused';
  if (w.startsAt && w.endsAt) return `${formatDateTime(w.startsAt)} – ${formatDateTime(w.endsAt)}`;
  if (w.endsAt) return `Ended ${formatDateTime(w.endsAt)}`;
  return 'Not scheduled';
}

function StateBadge({ m }: { m: PageMaintenance }) {
  if (m.next?.status === 'in_progress') return <Badge tone="sky" icon={<Wrench />}>In progress</Badge>;
  if (m.next?.status === 'scheduled') return <Badge tone="accent" icon={<CalendarClock />}>Scheduled</Badge>;
  const w = m.window;
  if (w.strategy !== 'manual' && !w.active) return <Badge tone="slate">Paused</Badge>;
  return <Badge tone="slate">{w.strategy === 'once' ? 'Ended' : 'Idle'}</Badge>;
}

function AnnounceModal({ page, m, onClose }: { page: AdminPageDetail; m: PageMaintenance; onClose: () => void }) {
  const [link, setLink] = useState<AnnouncementLink>(() => m.link ?? { ...DEFAULT_LINK });
  const set = (patch: Partial<AnnouncementLink>) => setLink((l) => ({ ...l, ...patch }));
  const save = useAction(() => spApi.announce(page.id, m.window.id, link), {
    invalidate: INVALIDATE,
    success: m.announced ? 'Announcement updated' : 'Maintenance announced',
    onSuccess: onClose,
  });
  const derived = m.link?.componentIds.length ? [] : m.componentIds;
  const names = new Map(page.components.map((c) => [c.id, c.name]));
  const reminders = REMINDERS.some((r) => r.value === String(link.notifyBeforeMinutes ?? ''))
    ? REMINDERS
    : [...REMINDERS, { value: String(link.notifyBeforeMinutes), label: reminderLabel(link.notifyBeforeMinutes) }];
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Megaphone />}
      title={m.announced ? 'Edit announcement' : 'Announce maintenance'}
      description={`${m.window.title} · ${when(m)}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            {m.announced ? 'Save' : 'Announce'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Public title" hint="Leave empty to use the window's title.">
          <Input value={link.title} placeholder={m.window.title} maxLength={300} onChange={(e) => set({ title: e.target.value })} />
        </Field>
        <Field label="What visitors should know" hint="Leave empty to use the window's description.">
          <Textarea rows={3} value={link.description} placeholder={m.window.description || 'What changes, and what to expect while it runs.'} onChange={(e) => set({ description: e.target.value })} />
        </Field>
        <Field
          label="Affected components"
          hint={
            link.componentIds.length
              ? undefined
              : derived.length
                ? `Leave empty to use the components whose monitors it covers: ${derived.map((id) => names.get(id) ?? id).join(', ')}.`
                : "Leave empty to use the components whose monitors it covers. None match right now, so it shows as page-wide."
          }
        >
          <MultiSelect
            value={link.componentIds}
            onChange={(v) => set({ componentIds: v })}
            placeholder="Derived from the window's monitors"
            emptyText="Save the page's components first"
            options={page.components.map((c) => ({ value: c.id, label: c.name, group: c.group || undefined }))}
          />
        </Field>
        <div className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
          <div className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Tell subscribers</div>
          <Toggle checked={link.notifySchedule} onChange={(v) => set({ notifySchedule: v })} label="When it's announced" description="Sent once the window is within 30 days of starting." />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm text-zinc-200">Reminder</div>
              <div className="text-xs text-zinc-500">Skipped when the announcement itself goes out inside this window.</div>
            </div>
            <Select
              className="w-48"
              aria-label="Reminder"
              value={String(link.notifyBeforeMinutes ?? '')}
              onChange={(e) => set({ notifyBeforeMinutes: e.target.value ? Number(e.target.value) : null })}
              options={reminders}
            />
          </div>
          <Toggle checked={link.notifyStart} onChange={(v) => set({ notifyStart: v })} label="When it starts" />
          <Toggle checked={link.notifyEnd} onChange={(v) => set({ notifyEnd: v })} label="When it ends" />
          {m.window.strategy === 'recurring' && (
            <Toggle
              checked={link.notifyEveryOccurrence}
              onChange={(v) => set({ notifyEveryOccurrence: v })}
              label="Every occurrence"
              description="Off: subscribers hear about the first occurrence only. Later ones still show on the page."
            />
          )}
        </div>
      </div>
    </Modal>
  );
}

function WindowRow({ page, m, isAdmin, auto, onEdit }: { page: AdminPageDetail; m: PageMaintenance; isAdmin: boolean; auto: boolean; onEdit: () => void }) {
  const remove = useAction(() => spApi.unannounce(page.id, m.window.id), { invalidate: INVALIDATE, success: 'No longer announced' });
  const names = new Map(page.components.map((c) => [c.id, c.name]));
  const shownAnyway = !m.announced && auto && m.componentIds.length > 0;
  const Icon = m.window.strategy === 'recurring' ? Repeat : CalendarClock;
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3.5">
      <span
        className={clsx(
          'mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ring-1',
          m.announced ? 'bg-accent-500/10 text-accent-300 ring-accent-500/30' : 'bg-zinc-900 text-zinc-500 ring-zinc-800',
        )}
      >
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium text-zinc-100">{m.link?.title || m.window.title}</span>
          <StateBadge m={m} />
          {m.announced ? (
            <Badge tone="emerald" icon={<Megaphone />}>
              Announced
            </Badge>
          ) : shownAnyway ? (
            <Badge tone="neutral" title="Shown because 'Show unannounced maintenance' is on. Subscribers aren't told.">
              Shown, not announced
            </Badge>
          ) : (
            <Badge tone="neutral" icon={<EyeOff />}>
              Hidden
            </Badge>
          )}
        </div>
        <div className="text-xs text-zinc-500">{when(m)}</div>
        {(m.announced || shownAnyway) && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {m.componentIds.length ? (
              m.componentIds.map((id) => (
                <span key={id} className="rounded bg-zinc-800/80 px-1.5 py-0.5 text-[11px] text-zinc-300">
                  {names.get(id) ?? id}
                </span>
              ))
            ) : (
              <span className="text-[11px] text-zinc-500">Whole page</span>
            )}
          </div>
        )}
        {m.link && (
          <div className="flex items-center gap-1.5 pt-0.5 text-[11px] text-zinc-500">
            <BellRing className="size-3" />
            {noticeSummary(m.link, m.window.strategy === 'recurring')}
          </div>
        )}
      </div>
      {isAdmin && (
        <div className="flex shrink-0 items-center gap-1">
          {m.announced ? (
            <>
              <Button size="sm" variant="ghost" icon={<Pencil />} onClick={onEdit}>
                Edit
              </Button>
              <Menu
                align="right"
                trigger={({ toggle }) => (
                  <IconButton label="More" onClick={toggle} disabled={remove.isPending}>
                    <Ellipsis className="size-4" />
                  </IconButton>
                )}
                items={[
                  {
                    label: 'Stop announcing',
                    icon: <EyeOff className="size-4" />,
                    danger: true,
                    onClick: async () => {
                      const ok = await confirmDialog({
                        title: 'Stop announcing this window?',
                        message: 'It disappears from the page unless "Show unannounced maintenance" covers it, and subscribers get no further notices about it.',
                        confirmLabel: 'Stop announcing',
                        danger: true,
                      });
                      if (ok) remove.mutate();
                    },
                  },
                ]}
              />
            </>
          ) : (
            <Button size="sm" icon={<Megaphone />} onClick={onEdit}>
              Announce
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

export function MaintenanceTab({ page, isAdmin, autoMaintenance }: { page: AdminPageDetail; isAdmin: boolean; autoMaintenance: boolean }) {
  const list = usePageMaintenance(page.id);
  const [editing, setEditing] = useState<string | null>(null);
  const [showPast, setShowPast] = useState(false);
  const all = list.data ?? [];
  const current = all.filter((m) => m.announced || m.next || (m.window.strategy === 'manual' && m.window.active));
  const past = all.filter((m) => !current.includes(m));
  const rows = showPast ? all : current;
  const open = all.find((m) => m.window.id === editing);
  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
      <SectionCard
        title="Maintenance windows"
        icon={<CalendarClock />}
        description="Announce a window to show it on this page and keep subscribers in the loop."
        bodyClassName=""
        actions={
          <ButtonLink to="/maintenance" size="sm" variant="ghost" icon={<CalendarPlus />}>
            Schedule maintenance
          </ButtonLink>
        }
      >
        {list.isLoading ? (
          <LoadingState className="py-10" />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => list.refetch()} />
        ) : !all.length ? (
          <EmptyState
            compact
            icon={<CalendarClock />}
            title="No maintenance windows"
            description="Schedule one under Maintenance; it mutes alerts for its monitors, and you can announce it here."
          />
        ) : (
          <>
            {rows.length ? (
              <ul className="divide-y divide-zinc-800/70">
                {rows.map((m) => (
                  <WindowRow key={m.window.id} page={page} m={m} isAdmin={isAdmin} auto={autoMaintenance} onEdit={() => setEditing(m.window.id)} />
                ))}
              </ul>
            ) : (
              <EmptyState compact icon={<CalendarClock />} title="Nothing coming up" description="No window is scheduled or running." />
            )}
            {past.length > 0 && (
              <button
                type="button"
                className="w-full border-t border-zinc-800/70 px-4 py-2.5 text-left text-xs text-zinc-500 hover:bg-zinc-800/30 hover:text-zinc-300"
                onClick={() => setShowPast((v) => !v)}
              >
                {showPast ? 'Hide past windows' : `Show ${past.length} past or paused ${past.length === 1 ? 'window' : 'windows'}`}
              </button>
            )}
          </>
        )}
      </SectionCard>
      <SectionCard title="How notices work" icon={<BellRing />}>
        <ol className="space-y-3 text-xs leading-relaxed text-zinc-400">
          <li>
            <span className="font-medium text-zinc-200">Announced.</span> Subscribers to the affected components hear about it once it is within 30 days.
          </li>
          <li>
            <span className="font-medium text-zinc-200">Reminder.</span> One more message shortly before it starts.
          </li>
          <li>
            <span className="font-medium text-zinc-200">Started and ended.</span> The page shows the affected components under maintenance while it runs.
          </li>
          <li className="border-t border-zinc-800 pt-3">
            Unannounced windows that cover this page's monitors are{' '}
            <span className="text-zinc-200">{autoMaintenance ? 'still shown, without notices' : 'hidden'}</span>. Change it under Appearance.
          </li>
          <li>Recurring windows send their notices for each run.</li>
        </ol>
      </SectionCard>
      {open && <AnnounceModal page={page} m={open} onClose={() => setEditing(null)} />}
    </div>
  );
}
