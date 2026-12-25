import { clsx } from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  EllipsisVertical,
  Eye,
  Hand,
  Layers,
  Pencil,
  Plus,
  Repeat,
  Settings2,
  Trash2,
  TriangleAlert,
  UserRoundCog,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, ApiError } from '../../lib/api';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatInZone, fromZonedInput, toZonedInput } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useUsers } from '../../lib/hooks';
import type { OverrideType } from '../../lib/types';
import { CopyField, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, SegmentedControl, Select, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Avatar, Badge, Button, ButtonLink, IconButton, Spinner, type BadgeTone } from '../../components/ui';
import { ManagedByCode } from '../../components/ManagedByCode';
import { OC, oc, useCalendars, useOcSchedule, useOcShifts, useSwaps, type OcLayerInput, type OnCallLayer, type OnCallSchedule, type TimelineOverride } from '../on-call/api';
import { Callout, countdown, Fact, formatHours, formatRange, People, swapHeadline, useNow, zoneLabel } from '../on-call/common';
import { HandoffPreviewModal } from '../on-call/Handoffs';
import { SwapCard, SwapRequestModal, type SwapDraft } from '../on-call/Swaps';
import {
  addDays,
  LayerModal,
  restrictionSummary,
  rotationSummary,
  ScheduleFormModal,
  ShiftTimeline,
  useUserColors,
  zonedMidnight,
  zonedWindow,
  type TimelineBand,
  type TimelineRow,
} from './parts';

const RANGES = [
  { value: '1', label: 'Day' },
  { value: '7', label: 'Week' },
  { value: '14', label: '2 weeks' },
  { value: '30', label: 'Month' },
] as const;
type RangeValue = (typeof RANGES)[number]['value'];

type Override = OnCallSchedule['overrides'][number];

const OVERRIDE_META: Record<OverrideType, { label: string; tone: BadgeTone }> = {
  replace: { label: 'Replace', tone: 'violet' },
  add: { label: 'Add', tone: 'emerald' },
  remove: { label: 'Remove', tone: 'rose' },
};

const SOURCE_META: Record<string, { label: string; tone: BadgeTone } | undefined> = {
  cover: { label: 'via cover request', tone: 'sky' },
  swap: { label: 'via swap', tone: 'sky' },
  time_off: { label: 'time off', tone: 'amber' },
  drag: { label: 'drawn on timeline', tone: 'neutral' },
};

const iso = (t: number) => new Date(t).toISOString();
const roundUp = (t: number, step = 15 * 60_000) => Math.ceil(t / step) * step;
const city = (tz: string) => (tz.split('/').pop() ?? tz).replace(/_/g, ' ');
const shortWhen = (v: string, tz: string) => formatInZone(v, tz, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const dayKey = (v: string, tz: string) => formatInZone(v, tz, { year: 'numeric', month: 'numeric', day: 'numeric' });
/**
 * "Dec 14, 2:00 PM → 6:00 PM", repeating the date only when the shift crosses midnight.
 * `horizon` is where the shift query stops: a shift cut off there has no real end yet.
 */
function shortSpan(start: string, end: string, tz: string, now: number, horizon: number): string {
  const started = Date.parse(start) <= now;
  if (Date.parse(end) >= horizon) return started ? 'now' : `from ${shortWhen(start, tz)}`;
  if (started) return `now → ${shortWhen(end, tz)}`;
  const endText = dayKey(start, tz) === dayKey(end, tz) ? formatInZone(end, tz, { hour: 'numeric', minute: '2-digit' }) : shortWhen(end, tz);
  return `${shortWhen(start, tz)} → ${endText}`;
}

function overrideText(o: Pick<Override, 'type' | 'userName' | 'replacesUserId' | 'replacesUserName'>): string {
  if (o.type === 'replace') return o.replacesUserId ? `${o.userName ?? 'Someone'} covers for ${o.replacesUserName ?? 'someone'}` : `${o.userName ?? 'Someone'} takes over the schedule`;
  if (o.type === 'add') return `${o.userName ?? 'Someone'} joins on call`;
  return `${o.userName ?? 'Someone'} is taken off call`;
}

function overrideDetail(o: TimelineOverride): string {
  const what = o.type === 'replace' ? (o.replacesUserName ? `Covers for ${o.replacesUserName}` : 'Takes over the schedule') : o.type === 'add' ? 'Joins on call' : 'Taken off call';
  const via = SOURCE_META[o.source] ? ` · ${SOURCE_META[o.source]!.label}` : '';
  return `${what}${via}${o.note ? ` · “${o.note}”` : ''}`;
}

/* ------------------------------------------------------------------ */

interface OverrideDraft {
  start?: number;
  end?: number;
  /** Who is being covered; null when nobody is on call (the override adds someone). */
  replaces?: string | null;
  type?: OverrideType;
  source: 'manual' | 'drag';
}

function OverrideModal({
  schedule,
  tz,
  draft,
  onClose,
  onAskInstead,
}: {
  schedule: OnCallSchedule;
  tz: string;
  draft: OverrideDraft;
  onClose: () => void;
  onAskInstead: (d: SwapDraft) => void;
}) {
  const me = useUser();
  const isAdmin = useCan('admin');
  const users = useUsers();
  const onCallNow = schedule.onCall.map((u) => u.id);
  const firstReplaces = draft.replaces !== undefined ? (draft.replaces ?? '') : onCallNow[0] && onCallNow[0] !== me.id ? onCallNow[0] : '';
  const [type, setType] = useState<OverrideType>(draft.type ?? 'replace');
  const [replaces, setReplaces] = useState(firstReplaces);
  const [userId, setUserId] = useState(isAdmin || firstReplaces === me.id ? '' : me.id);
  const start0 = draft.start ?? roundUp(Date.now());
  const [start, setStart] = useState(toZonedInput(iso(start0), tz));
  const [end, setEnd] = useState(toZonedInput(iso(draft.end ?? start0 + 86_400_000), tz));
  const [note, setNote] = useState('');
  const startIso = fromZonedInput(start, tz);
  const endIso = fromZonedInput(end, tz);
  const rangeOk = Boolean(startIso && endIso && Date.parse(endIso) > Date.parse(startIso));
  const sameUser = type === 'replace' && Boolean(userId) && userId === replaces;

  const userOptions = (users.data ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }));
  const participantOptions = schedule.participants.map((p) => ({ value: p.id, label: p.name, hint: onCallNow.includes(p.id) ? 'on call now' : undefined }));

  const save = useAction(
    () =>
      oc.createOverride(schedule.id, {
        type,
        userId,
        replacesUserId: type === 'replace' ? replaces || null : null,
        startAt: startIso!,
        endAt: endIso!,
        note: note.trim() || undefined,
        source: draft.source,
      }),
    { invalidate: [['schedule', schedule.id], 'schedules', 'oncall', 'overview', OC], success: 'Override scheduled', onSuccess: onClose },
  );

  const setDuration = (ms: number) => {
    if (startIso) setEnd(toZonedInput(iso(Date.parse(startIso) + ms), tz));
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<UserRoundCog />}
      title={draft.source === 'drag' ? 'Override this range' : 'Add override'}
      description="Temporarily change who is on call without touching the rotations."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!userId || !rangeOk || sameUser} loading={save.isPending} onClick={() => save.mutate()}>
            Schedule override
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <SegmentedControl
          value={type}
          onChange={setType}
          options={[
            { value: 'replace', label: 'Cover a shift' },
            { value: 'add', label: 'Add someone' },
            { value: 'remove', label: 'Remove someone' },
          ]}
        />
        <FormGrid>
          <Field label={type === 'replace' ? 'Who is covering' : type === 'add' ? 'Who joins' : 'Who is taken off'} required>
            <MultiSelect
              single
              value={userId ? [userId] : []}
              onChange={(v) => setUserId(v[0] ?? '')}
              options={type === 'remove' ? participantOptions : userOptions}
              placeholder="Choose a person…"
            />
          </Field>
          {type === 'replace' && (
            <Field label="Replacing" hint="Leave empty to take over the whole schedule." error={sameUser ? 'Pick someone else to cover this shift' : undefined}>
              <MultiSelect
                single
                value={replaces ? [replaces] : []}
                onChange={(v) => setReplaces(v[0] ?? '')}
                options={participantOptions}
                placeholder="Everyone on call"
              />
            </Field>
          )}
        </FormGrid>
        <FormGrid>
          <Field label="Starts" htmlFor="ov-start">
            <Input id="ov-start" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label="Ends" htmlFor="ov-end" error={start && end && !rangeOk ? 'Must be after the start' : undefined}>
            <Input id="ov-end" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
          </Field>
        </FormGrid>
        <div className="-mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-zinc-500">Duration:</span>
          {[
            ['1 hour', 3_600_000],
            ['4 hours', 4 * 3_600_000],
            ['1 day', 86_400_000],
            ['3 days', 3 * 86_400_000],
            ['1 week', 7 * 86_400_000],
          ].map(([label, ms]) => (
            <button
              key={label}
              type="button"
              onClick={() => setDuration(ms as number)}
              className="rounded-md border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800/60"
            >
              {label}
            </button>
          ))}
          <span className="ml-auto text-[11px] text-zinc-500">
            Times in {tz === (me.timezone || browserTimezone()) ? 'your time zone' : tz} ({zoneLabel(tz, startIso ?? Date.now())})
          </span>
        </div>
        <Field label="Note" htmlFor="ov-note">
          <Input id="ov-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="e.g. Swapping for Sam's vacation" />
        </Field>
        {type === 'replace' && replaces === me.id && (
          <Callout
            tone="sky"
            icon={<Hand />}
            action={
              <Button
                size="xs"
                onClick={() => onAskInstead({ scheduleId: schedule.id, kind: 'cover', ...(startIso && endIso && rangeOk ? { startAt: startIso, endAt: endIso } : {}) })}
              >
                Ask for cover
              </Button>
            }
          >
            Not sure who is free? Ask instead: Opsvorn suggests teammates who are free and the first to accept takes the shift.
          </Callout>
        )}
        {!isAdmin && <p className="text-[11px] text-zinc-500">As a responder you can only create overrides that involve yourself.</p>}
      </div>
    </Modal>
  );
}

function IcalModal({ schedule, onClose }: { schedule: { id: string }; onClose: () => void }) {
  const [onlyMe, setOnlyMe] = useState(true);
  const [url, setUrl] = useState<string | null>(null);
  const gen = useAction(() => api.icalUrl(schedule.id, onlyMe), { silent: true, onSuccess: (r) => setUrl(r.url) });
  return (
    <Modal open onClose={onClose} icon={<CalendarPlus />} title="Subscribe in your calendar" description="Add shifts to Google Calendar, Outlook or Apple Calendar with an iCal feed (next 60 days, kept up to date).">
      <div className="flex flex-col gap-4">
        <Toggle
          checked={onlyMe}
          onChange={(v) => {
            setOnlyMe(v);
            setUrl(null);
          }}
          label="Only my shifts"
          description="Turn off to include everyone's shifts on this schedule."
        />
        {url ? (
          <>
            <CopyField value={url} />
            <div className="flex flex-wrap gap-2">
              <a href={url.replace(/^https?:/, 'webcal:')} className="text-xs text-accent-300 hover:text-accent-200">
                Open in calendar app →
              </a>
            </div>
            <p className="text-[11px] text-zinc-500">Anyone with this link can read the feed. It stays valid for 5 years.</p>
          </>
        ) : (
          <Button variant="primary" icon={<CalendarPlus />} loading={gen.isPending} onClick={() => gen.mutate()}>
            Generate subscription URL
          </Button>
        )}
      </div>
    </Modal>
  );
}

function SettingsModal({ s, onClose }: { s: OnCallSchedule; onClose: () => void }) {
  const users = useUsers();
  const channels = useChannels();
  const calendars = useCalendars();
  const [owners, setOwners] = useState(s.ownerIds);
  const [team, setTeam] = useState(s.team ?? '');
  const [channelIds, setChannelIds] = useState(s.channelIds);
  const [handoffReports, setHandoffReports] = useState(s.handoffReports);
  const [coverageAlerts, setCoverageAlerts] = useState(s.coverageAlerts);
  const [calendar, setCalendar] = useState(s.holidayCalendar ?? '');
  const [slack, setSlack] = useState(s.slackUserGroupId ?? '');
  const slackOk = /^(S[A-Z0-9]{4,20})?$/.test(slack.trim());

  const save = useAction(
    () =>
      oc.updateSchedule(s.id, {
        ownerIds: owners,
        team: team.trim() || null,
        channelIds,
        handoffReports,
        coverageAlerts,
        holidayCalendar: calendar || null,
        slackUserGroupId: slack.trim() || null,
      }),
    { invalidate: [['schedule', s.id], 'schedules', OC], success: 'Schedule settings saved', onSuccess: onClose },
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Settings2 />}
      title="Schedule settings"
      description="Who hears about this schedule, and what Opsvorn does around shift changes."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!slackOk} loading={save.isPending} onClick={() => save.mutate()}>
            Save settings
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Owners" hint="Hear about coverage gaps. With no owners, every admin does.">
            <MultiSelect
              value={owners}
              onChange={setOwners}
              options={(users.data ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }))}
              placeholder="All admins"
            />
          </Field>
          <Field label="Team" htmlFor="sched-team" hint="Groups schedules in reports.">
            <Input id="sched-team" value={team} onChange={(e) => setTeam(e.target.value)} maxLength={100} placeholder="e.g. Platform" />
          </Field>
        </FormGrid>
        <Field
          label="Notification channels"
          hint={
            <>
              Handoff reports, coverage alerts and swap updates are also posted here. Manage channels in <Link to="/channels" className="text-accent-300 hover:text-accent-200">Channels</Link>.
            </>
          }
        >
          <MultiSelect
            value={channelIds}
            onChange={setChannelIds}
            options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.enabled ? c.type : `${c.type} · disabled` }))}
            placeholder="No channels"
            emptyText="No notification channels yet"
          />
        </Field>
        <div className="flex flex-col gap-3 rounded-lg border border-zinc-800/80 p-3">
          <Toggle
            checked={handoffReports}
            onChange={setHandoffReports}
            label="Handoff reports"
            description="At every shift change, the incoming person gets what happened on the last shift: pages, incidents, open alerts and notes."
          />
          <Toggle
            checked={coverageAlerts}
            onChange={setCoverageAlerts}
            label="Coverage alerts"
            description="Warn owners when the next two weeks have stretches with nobody on call."
          />
        </div>
        <FormGrid>
          <Field label="Holiday calendar" hint="Holidays are shaded on the timeline and count toward on-call burden.">
            <Select
              value={calendar}
              onChange={(e) => setCalendar(e.target.value)}
              options={[{ value: '', label: 'None' }, ...(calendars.data ?? []).map((c) => ({ value: c.id, label: c.builtin ? c.name : `${c.name} (custom)` }))]}
            />
          </Field>
          <Field
            label="Slack user group"
            htmlFor="sched-slack"
            error={slackOk ? undefined : 'Slack user group ids look like S0123ABCD'}
            hint={
              <>
                Keeps the group's members equal to who is on call. Connect Slack in <Link to="/on-call/settings" className="text-accent-300 hover:text-accent-200">On-call settings</Link>.
              </>
            }
          >
            <Input id="sched-slack" value={slack} onChange={(e) => setSlack(e.target.value.toUpperCase())} placeholder="S0123ABCD" maxLength={24} />
          </Field>
        </FormGrid>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */

/** `?at=` accepts an ISO instant, or a bare YYYY-MM-DD read as midnight in the viewer's zone. */
function parseAt(raw: string | null, tz: string): number | null {
  if (!raw) return null;
  const v = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? fromZonedInput(`${raw}T00:00`, tz) : raw;
  const t = v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
}

function ScheduleView({ s }: { s: OnCallSchedule }) {
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const canRespond = useCan('responder');
  const me = useUser();
  const now = useNow(60_000);
  const channels = useChannels();
  const calendars = useCalendars();

  // ?at=<iso> (from coverage alerts and My on-call) opens the week around that moment and marks it.
  const [params, setParams] = useSearchParams();
  const atRaw = params.get('at');
  const localTz = me.timezone || browserTimezone();
  const focusAt = useMemo(() => parseAt(atRaw, localTz), [atRaw, localTz]);
  const [range, setRange] = useState<RangeValue>(focusAt != null ? '7' : '14');
  const [anchor, setAnchor] = useState(() => focusAt ?? Date.now());
  useEffect(() => {
    if (focusAt != null) setAnchor(focusAt);
  }, [focusAt]);
  const [zone, setZone] = useState<'local' | 'schedule'>('local');
  const tz = zone === 'schedule' ? s.timezone : localTz;
  const days = Number(range);
  const { from, to } = useMemo(() => zonedWindow(anchor, days, tz), [anchor, days, tz]);
  const atToday = useMemo(() => zonedWindow(Date.now(), days, tz).from === from, [days, tz, from]);
  const shifts = useOcShifts(s.id, iso(from), iso(to));
  const [upFrom] = useState(() => Math.floor(Date.now() / 300_000) * 300_000);
  const upTo = upFrom + 14 * 86_400_000;
  const upcomingQ = useOcShifts(s.id, iso(upFrom), iso(upTo));
  const requests = useSwaps({ scope: 'all', scheduleId: s.id, status: 'requested' });
  const colorFor = useUserColors(s, s.overrides.map((o) => o.userId));

  const [editOpen, setEditOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [icalOpen, setIcalOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [overrideDraft, setOverrideDraft] = useState<OverrideDraft | null>(null);
  const [swapDraft, setSwapDraft] = useState<SwapDraft | null>(null);
  const [layerModal, setLayerModal] = useState<{ index: number; layer?: OnCallLayer } | null>(null);

  const inv = [['schedule', s.id], 'schedules', 'oncall', 'overview', OC];
  const saveLayers = useAction((layers: OcLayerInput[]) => oc.updateSchedule(s.id, { layers }), {
    invalidate: inv,
    success: 'Rotations saved',
    onSuccess: () => setLayerModal(null),
  });
  const removeOverride = useAction((id: string) => api.deleteOverride(id), { invalidate: inv, success: 'Override removed' });
  const remove = useAction(() => api.deleteSchedule(s.id), {
    invalidate: ['schedules', 'oncall', 'overview', 'policies', OC],
    success: 'Schedule deleted',
    onSuccess: () => navigate('/schedules'),
  });

  const d = shifts.data;
  const pending = (d?.swaps ?? []).filter((w) => w.status === 'requested');
  const rows: TimelineRow[] = !d
    ? []
    : [
        { id: 'final', label: 'On call', sub: canRespond ? 'drag to override' : 'after overrides', shifts: d.final, emphasis: true, selectable: canRespond },
        ...(pending.length
          ? [
              {
                id: 'requests',
                label: 'Cover requests',
                sub: 'waiting for an answer',
                variant: 'request' as const,
                shifts: pending.map((w) => ({ userId: w.requesterId, name: w.requesterName ?? 'Someone', start: w.startAt, end: w.endAt, detail: swapHeadline(w, me.id) })),
              },
            ]
          : []),
        ...(d.overrides.length
          ? [
              {
                id: 'overrides',
                label: 'Overrides',
                sub: 'win over rotations',
                variant: 'override' as const,
                shifts: d.overrides.map((o) => ({
                  userId: o.userId,
                  name: o.type === 'remove' ? `${o.userName ?? 'Someone'} off` : (o.userName ?? 'Someone'),
                  start: o.start,
                  end: o.end,
                  detail: overrideDetail(o),
                  className: o.type === 'remove' ? 'bg-zinc-800 text-zinc-400 line-through ring-1 ring-zinc-600 ring-inset' : undefined,
                })),
              },
            ]
          : []),
        ...[...d.layers].reverse().map((l) => ({
          id: l.layerId,
          label: l.name,
          sub: l.shadow ? 'shadow · never escalated' : 'rotation',
          shifts: l.shifts,
          variant: l.shadow ? ('shadow' as const) : undefined,
        })),
        ...(d.holidays.length
          ? [
              {
                id: 'holidays',
                label: 'Holidays',
                sub: calendars.data?.find((c) => c.id === s.holidayCalendar)?.name ?? s.holidayCalendar ?? undefined,
                variant: 'holiday' as const,
                shifts: d.holidays.map((h) => ({
                  userId: `holiday-${h.date}`,
                  name: h.name,
                  start: iso(zonedMidnight(h.date, d.timezone)),
                  end: iso(zonedMidnight(addDays(h.date, 1), d.timezone)),
                  detail: h.custom ? 'Custom holiday' : 'Public holiday',
                })),
              },
            ]
          : []),
        ...(d.timeOff.length
          ? [
              {
                id: 'time-off',
                label: 'Time off',
                sub: 'participants away',
                variant: 'timeoff' as const,
                shifts: d.timeOff.map((t) => ({ userId: t.userId, name: t.name, start: t.start, end: t.end, detail: t.note || 'Time off' })),
              },
            ]
          : []),
      ];
  // Hours that already passed cannot be covered any more, so only what is left of a gap counts.
  const gaps = (d?.gaps ?? []).filter((g) => Date.parse(g.end) > now).map((g) => (Date.parse(g.start) < now ? { ...g, start: iso(now) } : g));
  const bands: TimelineBand[] = !d
    ? []
    : [
        ...gaps.map((g) => ({ start: Date.parse(g.start), end: Date.parse(g.end), kind: 'gap' as const, label: 'No one on call' })),
        ...d.holidays.map((h) => ({ start: zonedMidnight(h.date, d.timezone), end: zonedMidnight(addDays(h.date, 1), d.timezone), kind: 'holiday' as const, label: h.name })),
      ];
  const gapHours = gaps.reduce((sum, g) => sum + (Date.parse(g.end) - Date.parse(g.start)) / 3_600_000, 0);
  const firstGap = gaps[0];

  const onSelect = (a: Date, b: Date) => {
    const t = a.getTime();
    const who = d?.final.find((sh) => Date.parse(sh.start) <= t && Date.parse(sh.end) > t)?.userId ?? null;
    setOverrideDraft({ start: t, end: b.getTime(), replaces: who, type: who ? 'replace' : 'add', source: 'drag' });
  };

  const upcoming = (upcomingQ.data?.final ?? []).filter((sh) => Date.parse(sh.end) > now).slice(0, 8);
  const nextUp = upcoming.find((sh) => Date.parse(sh.start) > now && !s.onCall.some((u) => u.id === sh.userId));
  const currentOnLayer = (layerId: string) =>
    upcomingQ.data?.layers.find((l) => l.layerId === layerId)?.shifts.find((sh) => Date.parse(sh.start) <= now && Date.parse(sh.end) > now)?.name;
  const layersInput = (): OcLayerInput[] => s.layers.map((l) => ({ ...l }));
  const moveLayer = (i: number, dir: -1 | 1) => {
    const next = layersInput();
    const j = i + dir;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j]!, next[i]!];
    saveLayers.mutate(next);
  };
  const canDeleteOverride = (o: Override) => isAdmin || o.userId === me.id || o.replacesUserId === me.id;
  const channelNames = s.channelIds.map((id) => channels.data?.find((c) => c.id === id)?.name).filter(Boolean);
  const calendarName = s.holidayCalendar ? (calendars.data?.find((c) => c.id === s.holidayCalendar)?.name ?? s.holidayCalendar) : null;
  const dayFmt: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' };
  const legend = [
    ...s.participants,
    ...s.overrides.map((o) => ({ id: o.userId, name: o.userName ?? 'Unknown' })),
    ...s.shadows,
  ].filter((p, i, arr) => arr.findIndex((x) => x.id === p.id) === i);

  return (
    <>
      <PageHeader
        back={{ to: '/schedules', label: 'Schedules' }}
        title={s.name}
        description={s.description || undefined}
        meta={
          <>
            <Badge tone="neutral">{s.timezone}</Badge>
            {s.team && <Badge tone="accent">{s.team}</Badge>}
            <span className="text-xs text-zinc-500">
              {s.layers.length} rotation{s.layers.length === 1 ? '' : 's'} · {s.participants.length} participant{s.participants.length === 1 ? '' : 's'}
              {s.owners.length > 0 && <> · owned by {s.owners.map((o) => o.name).join(', ')}</>}
            </span>
          </>
        }
        actions={
          <>
            <Button icon={<CalendarPlus />} onClick={() => setIcalOpen(true)}>
              Subscribe
            </Button>
            {canRespond && (
              <Button icon={<Hand />} onClick={() => setSwapDraft({ scheduleId: s.id, kind: 'cover' })}>
                Request cover
              </Button>
            )}
            {canRespond && (
              <Button variant={isAdmin ? 'secondary' : 'primary'} icon={<UserRoundCog />} onClick={() => setOverrideDraft({ source: 'manual' })}>
                Add override
              </Button>
            )}
            {isAdmin && (
              <>
                <Button icon={<Pencil />} onClick={() => setEditOpen(true)}>
                  Edit
                </Button>
                <Menu
                  items={[
                    { label: 'Schedule settings', icon: <Settings2 />, onClick: () => setSettingsOpen(true) },
                    {
                      label: 'Delete schedule',
                      icon: <Trash2 />,
                      danger: true,
                      onClick: async () => {
                        if (
                          await confirmDialog({
                            title: `Delete ${s.name}?`,
                            message: 'Escalation policies that target this schedule will stop paging it. This cannot be undone.',
                            confirmLabel: 'Delete schedule',
                            danger: true,
                          })
                        )
                          remove.mutate();
                      },
                    },
                  ]}
                  trigger={({ toggle }) => (
                    <IconButton label="More actions" onClick={toggle} variant="secondary">
                      <EllipsisVertical />
                    </IconButton>
                  )}
                />
              </>
            )}
          </>
        }
      />
      <ManagedByCode kind="Schedule" id={s.id} className="mb-5" />
      {editOpen && <ScheduleFormModal open schedule={s} onClose={() => setEditOpen(false)} />}
      {settingsOpen && <SettingsModal s={s} onClose={() => setSettingsOpen(false)} />}
      {overrideDraft && (
        <OverrideModal
          schedule={s}
          tz={tz}
          draft={overrideDraft}
          onClose={() => setOverrideDraft(null)}
          onAskInstead={(draft) => {
            setOverrideDraft(null);
            setSwapDraft(draft);
          }}
        />
      )}
      <SwapRequestModal open={Boolean(swapDraft)} draft={swapDraft ?? undefined} onClose={() => setSwapDraft(null)} />
      <HandoffPreviewModal scheduleId={handoffOpen ? s.id : null} onClose={() => setHandoffOpen(false)} />
      {icalOpen && <IcalModal schedule={s} onClose={() => setIcalOpen(false)} />}
      {layerModal && (
        <LayerModal
          open
          index={layerModal.index}
          layer={layerModal.layer}
          timezone={s.timezone}
          onClose={() => setLayerModal(null)}
          saving={saveLayers.isPending}
          onSave={(l) => {
            const next = layersInput();
            if (layerModal.layer) next[layerModal.index] = l;
            else next.push(l);
            saveLayers.mutate(next);
          }}
        />
      )}

      <div className="mb-5 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <SectionCard
          title="On call now"
          actions={
            s.layers.length > 0 && (
              <Button size="sm" variant="ghost" icon={<Eye />} onClick={() => setHandoffOpen(true)}>
                Preview handoff
              </Button>
            )
          }
        >
          {s.onCall.length ? (
            <div className="flex flex-wrap gap-x-8 gap-y-4">
              {s.onCall.map((u) => {
                const cur = upcomingQ.data?.final.find((sh) => sh.userId === u.id && Date.parse(sh.start) <= now && Date.parse(sh.end) > now);
                return (
                  <div key={u.id} className="flex items-center gap-3">
                    <div className="relative">
                      <Avatar name={u.name} size="lg" />
                      <span className="absolute -right-0.5 -bottom-0.5 size-3 rounded-full bg-emerald-400 ring-2 ring-zinc-900" />
                    </div>
                    <div>
                      <div className="text-[14px] font-medium text-zinc-100">
                        {u.name}
                        {u.id === me.id && <span className="ml-1.5 text-xs font-normal text-accent-300">(you)</span>}
                      </div>
                      <div className="text-xs text-zinc-500">
                        {cur && Date.parse(cur.end) >= upTo ? (
                          'No handoff in the next two weeks'
                        ) : cur ? (
                          <>
                            until {formatInZone(cur.end, tz, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · {countdown(cur.end, now)} left
                          </>
                        ) : (
                          'on call'
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-[13px] text-amber-300/90">
              <span className="size-2 rounded-full bg-amber-400" />
              Nobody is on call right now{s.layers.length ? ' (outside all rotation windows).' : ' — add a rotation to get started.'}
            </div>
          )}
          {nextUp && (
            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-zinc-800/60 pt-3 text-xs text-zinc-400">
              <span className="text-zinc-500">Next up</span>
              <Avatar name={nextUp.name} size="xs" />
              <span className="text-zinc-200">
                {nextUp.name}
                {nextUp.userId === me.id && <span className="ml-1 text-accent-300">(you)</span>}
              </span>
              <span>
                from {shortWhen(nextUp.start, tz)} · in {countdown(nextUp.start, now)}
              </span>
            </div>
          )}
          {s.shadows.length > 0 && (
            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-zinc-800/60 pt-3 text-xs text-zinc-400">
              <Badge tone="violet">shadowing</Badge>
              <People people={s.shadows} />
              <span className="text-zinc-500">gets every page, never escalated to</span>
            </div>
          )}
        </SectionCard>
        <SectionCard title="Upcoming shifts" bodyClassName="">
          {!upcomingQ.data ? (
            <div className="flex justify-center p-4">
              <Spinner />
            </div>
          ) : !upcoming.length ? (
            <p className="p-4 text-xs text-zinc-500">No shifts in the next two weeks.</p>
          ) : (
            <ul className="max-h-56 divide-y divide-zinc-800/60 overflow-y-auto">
              {upcoming.map((sh) => (
                <li key={`${sh.userId}-${sh.start}`} className="flex items-center gap-2.5 px-4 py-2">
                  <span className={clsx('size-2 shrink-0 rounded-full', colorFor(sh.userId))} />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{sh.name}</span>
                  <span
                    className="shrink-0 text-right text-[11px] whitespace-nowrap text-zinc-500 tabular-nums"
                    title={`${formatInZone(sh.start, tz)} → ${Date.parse(sh.end) >= upTo ? 'beyond the next two weeks' : formatInZone(sh.end, tz)} (${zoneLabel(tz, sh.start)})`}
                  >
                    {shortSpan(sh.start, sh.end, tz, now, upTo)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      <SectionCard
        className="mb-5"
        title="Timeline"
        description={`Times in ${tz === localTz ? 'your time zone' : tz} (${zoneLabel(tz, from)}).${canRespond ? ' Drag across the On call row to add an override.' : ''}`}
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {s.timezone !== localTz && (
              <SegmentedControl
                size="sm"
                value={zone}
                onChange={setZone}
                options={[
                  { value: 'local', label: 'My time' },
                  { value: 'schedule', label: city(s.timezone) },
                ]}
              />
            )}
            <SegmentedControl size="sm" value={range} onChange={setRange} options={RANGES.map((r) => ({ value: r.value, label: r.label }))} />
            <div className="flex items-center">
              <IconButton label="Previous" size="sm" onClick={() => setAnchor((a) => a - days * 86_400_000)}>
                <ChevronLeft />
              </IconButton>
              <Button
                size="xs"
                variant="ghost"
                disabled={atToday && focusAt == null}
                onClick={() => {
                  setAnchor(Date.now());
                  if (focusAt != null)
                    setParams(
                      (p) => {
                        p.delete('at');
                        return p;
                      },
                      { replace: true },
                    );
                }}
              >
                Today
              </Button>
              <IconButton label="Next" size="sm" onClick={() => setAnchor((a) => a + days * 86_400_000)}>
                <ChevronRight />
              </IconButton>
            </div>
          </div>
        }
      >
        {shifts.error ? (
          <ErrorState error={shifts.error} onRetry={() => void shifts.refetch()} />
        ) : !d ? (
          <LoadingState />
        ) : !s.layers.length && !d.final.length ? (
          <EmptyState
            compact
            icon={<Layers />}
            title="No rotations yet"
            description="Add a rotation to see who is on call over time."
            action={
              isAdmin && (
                <Button size="sm" icon={<Plus />} onClick={() => setLayerModal({ index: s.layers.length })}>
                  Add rotation
                </Button>
              )
            }
          />
        ) : (
          <div className={clsx('flex flex-col gap-3 transition-opacity', shifts.isFetching && 'opacity-60')}>
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <span>
                {formatInZone(iso(from), tz, dayFmt)} – {formatInZone(iso(to - 1), tz, dayFmt)}
              </span>
              {focusAt != null && (
                <Badge tone="sky">
                  marked {formatInZone(iso(focusAt), tz, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                </Badge>
              )}
            </div>
            {firstGap && (
              <Callout
                tone="rose"
                icon={<TriangleAlert />}
                action={
                  canRespond && (
                    <Button
                      size="xs"
                      onClick={() => setOverrideDraft({ start: Date.parse(firstGap.start), end: Date.parse(firstGap.end), replaces: null, type: 'add', source: 'manual' })}
                    >
                      {gaps.length === 1 ? 'Cover the gap' : 'Cover the first gap'}
                    </Button>
                  )
                }
              >
                Nobody is on call for {formatHours(gapHours)} in this range ({gaps.length === 1 ? 'one gap: ' : `${gaps.length} gaps, first `}
                {formatRange(firstGap.start, firstGap.end, tz)}). Escalations that target this schedule page nobody then.
              </Callout>
            )}
            <ShiftTimeline from={from} to={to} rows={rows} bands={bands} colorFor={colorFor} timezone={tz} focusAt={focusAt} onSelect={canRespond ? onSelect : undefined} />
            {legend.length > 0 && (
              <div className="flex flex-wrap gap-x-4 gap-y-1.5 border-t border-zinc-800/60 pt-3">
                {legend.map((p) => (
                  <span key={p.id} className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                    <span className={clsx('size-2.5 rounded-sm', colorFor(p.id))} />
                    {p.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </SectionCard>

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
        <SectionCard
          title="Rotations"
          icon={<Repeat />}
          description="Later rotations take precedence wherever they have someone on call."
          actions={
            isAdmin && (
              <Button size="sm" icon={<Plus />} onClick={() => setLayerModal({ index: s.layers.length })}>
                Add rotation
              </Button>
            )
          }
          bodyClassName={s.layers.length ? '' : undefined}
        >
          {!s.layers.length ? (
            <p className="text-xs text-zinc-500">No rotations. Add one with the people who share this on-call duty.</p>
          ) : (
            <ul className="divide-y divide-zinc-800/70">
              {s.layers.map((l, i) => {
                const names = new Map(s.participants.map((p) => [p.id, p.name]));
                const current = currentOnLayer(l.id);
                return (
                  <li key={l.id} className="flex flex-col gap-2.5 px-4 py-3.5">
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-medium text-zinc-100">{l.name}</span>
                          <Badge tone="neutral">{l.rotationType}</Badge>
                          {l.shadow && (
                            <Badge tone="violet" title="Gets every page, never escalated to, doesn't count as coverage">
                              shadow
                            </Badge>
                          )}
                          {current && <Badge tone="emerald">now: {current}</Badge>}
                        </div>
                        <div className="mt-0.5 text-xs text-zinc-500">
                          {rotationSummary(l)} · from {formatInZone(l.startAt, s.timezone)} {zoneLabel(s.timezone, l.startAt)}
                        </div>
                        {(l.activeFrom || l.activeUntil) && (
                          <div className="mt-0.5 text-xs text-zinc-400">
                            Coverage: {formatInZone(l.activeFrom ?? l.startAt, s.timezone)} to {l.activeUntil ? formatInZone(l.activeUntil, s.timezone) : 'ongoing'}
                          </div>
                        )}
                        {l.restrictions?.length ? (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {l.restrictions.map((r, k) => (
                              <Badge key={k} tone="sky">
                                {restrictionSummary(r)}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                      </div>
                      {isAdmin && (
                        <div className="flex shrink-0 items-center">
                          <IconButton label="Move up (lower precedence)" size="sm" disabled={i === 0 || saveLayers.isPending} onClick={() => moveLayer(i, -1)}>
                            <ArrowUp />
                          </IconButton>
                          <IconButton
                            label="Move down (higher precedence)"
                            size="sm"
                            disabled={i === s.layers.length - 1 || saveLayers.isPending}
                            onClick={() => moveLayer(i, 1)}
                          >
                            <ArrowDown />
                          </IconButton>
                          <IconButton label="Edit rotation" size="sm" onClick={() => setLayerModal({ index: i, layer: l })}>
                            <Pencil />
                          </IconButton>
                          <IconButton
                            label="Delete rotation"
                            size="sm"
                            onClick={async () => {
                              if (await confirmDialog({ title: `Delete ${l.name}?`, message: 'Its shifts disappear from the schedule.', confirmLabel: 'Delete', danger: true }))
                                saveLayers.mutate(layersInput().filter((_, k) => k !== i));
                            }}
                          >
                            <Trash2 />
                          </IconButton>
                        </div>
                      )}
                    </div>
                    {l.participants.length ? (
                      <ol className="flex flex-wrap items-center gap-1.5">
                        {l.participants.map((p, k) => (
                          <li key={`${p}-${k}`} className="flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-950/50 py-0.5 pr-2.5 pl-0.5">
                            <Avatar name={names.get(p) ?? '?'} size="xs" />
                            <span className="text-[11px] text-zinc-300">{names.get(p) ?? 'Unknown'}</span>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="text-xs text-amber-300/80">No participants — this rotation never pages anyone.</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </SectionCard>

        <SectionCard
          title="Overrides"
          icon={<UserRoundCog />}
          description="Active and upcoming."
          actions={
            canRespond && (
              <Button size="sm" icon={<Plus />} onClick={() => setOverrideDraft({ source: 'manual' })}>
                Add override
              </Button>
            )
          }
          bodyClassName={s.overrides.length ? '' : undefined}
        >
          {!s.overrides.length ? (
            <p className="text-xs text-zinc-500">No overrides. Use them for vacations, swaps and extra coverage, or drag across the timeline.</p>
          ) : (
            <ul className="divide-y divide-zinc-800/70">
              {s.overrides.map((o) => {
                const active = Date.parse(o.startAt) <= now && Date.parse(o.endAt) > now;
                const src = SOURCE_META[o.source];
                return (
                  <li key={o.id} className="flex items-start gap-3 px-4 py-3">
                    <Avatar name={o.userName ?? '?'} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] text-zinc-200">{overrideText(o)}</span>
                        <Badge tone={OVERRIDE_META[o.type].tone}>{OVERRIDE_META[o.type].label}</Badge>
                        {active && <Badge tone="emerald">active</Badge>}
                        {src &&
                          (o.swapId && (o.source === 'swap' || o.source === 'cover') ? (
                            <Link to={`/on-call/swaps?request=${o.swapId}`} className="rounded-full hover:opacity-80">
                              <Badge tone={src.tone}>{src.label}</Badge>
                            </Link>
                          ) : (
                            <Badge tone={src.tone}>{src.label}</Badge>
                          ))}
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-500">
                        {formatRange(o.startAt, o.endAt, tz)} ·{' '}
                        {active ? (
                          <>
                            ends <RelativeTime value={o.endAt} />
                          </>
                        ) : (
                          <>
                            starts <RelativeTime value={o.startAt} />
                          </>
                        )}
                        {o.createdByName && <> · by {o.createdByName}</>}
                      </div>
                      {o.note && <div className="mt-1 text-xs text-zinc-400">“{o.note}”</div>}
                    </div>
                    {canRespond && canDeleteOverride(o) && (
                      <IconButton
                        label="Remove override"
                        size="sm"
                        onClick={async () => {
                          if (await confirmDialog({ title: 'Remove override?', message: overrideText(o), confirmLabel: 'Remove', danger: true }))
                            removeOverride.mutate(o.id);
                        }}
                      >
                        <Trash2 />
                      </IconButton>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </SectionCard>

        <SectionCard
          title="Cover requests"
          icon={<Hand />}
          description="Open swap and cover requests on this schedule."
          actions={
            canRespond && (
              <Button size="sm" icon={<Plus />} onClick={() => setSwapDraft({ scheduleId: s.id, kind: 'cover' })}>
                Request cover
              </Button>
            )
          }
        >
          {requests.isLoading ? (
            <div className="flex justify-center p-2">
              <Spinner />
            </div>
          ) : requests.data?.length ? (
            <div className="flex flex-col gap-2">
              {requests.data.map((w) => (
                <SwapCard key={w.id} w={w} compact />
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">No open requests. Going away? Ask for cover and Opsvorn suggests who is free.</p>
          )}
        </SectionCard>

        <SectionCard
          title="Settings"
          icon={<Settings2 />}
          description="Who hears about this schedule, and what happens around shift changes."
          actions={
            isAdmin && (
              <Button size="sm" icon={<Pencil />} onClick={() => setSettingsOpen(true)}>
                Edit
              </Button>
            )
          }
        >
          <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
            <Fact label="Owners">
              <People people={s.owners} empty="All admins" />
            </Fact>
            <Fact label="Team">{s.team ?? <span className="text-zinc-500">None</span>}</Fact>
            <Fact label="Channels">{channelNames.length ? channelNames.join(', ') : <span className="text-zinc-500">None</span>}</Fact>
            <Fact label="Holiday calendar">{calendarName ?? <span className="text-zinc-500">None</span>}</Fact>
            <Fact label="Handoff reports">{s.handoffReports ? 'At every shift change' : <span className="text-zinc-500">Off</span>}</Fact>
            <Fact label="Coverage alerts">{s.coverageAlerts ? 'Gaps in the next 2 weeks' : <span className="text-zinc-500">Off</span>}</Fact>
            <Fact label="Slack user group">
              {s.slackUserGroupId ? <code className="font-mono text-xs text-zinc-300">{s.slackUserGroupId}</code> : <span className="text-zinc-500">Not synced</span>}
            </Fact>
          </div>
        </SectionCard>
      </div>
    </>
  );
}

export default function ScheduleDetail() {
  const { id } = useParams();
  const q = useOcSchedule(id);
  useDocumentTitle(q.data?.name ?? 'Schedule');
  if (q.isLoading) return <LoadingState />;
  if (q.error) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <EmptyState
          icon={<CalendarClock />}
          title="Schedule not found"
          action={
            <ButtonLink to="/schedules" variant="primary">
              Back to schedules
            </ButtonLink>
          }
        />
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (!q.data) return null;
  return <ScheduleView s={q.data} />;
}
