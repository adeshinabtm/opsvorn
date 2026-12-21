import { clsx } from 'clsx';
import { BellRing, CalendarHeart, Check, MonitorSmartphone, Plus, RefreshCw, Send, Smartphone, UsersRound, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, Select } from '../../components/form';
import { Badge, Button, Muted } from '../../components/ui';
import { api } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { OC, oc, useCalendars, useHolidays, useOcSchedules, usePushSubscriptions, useSlack } from './api';
import { currentSubscription, deviceName, isInstalled, pushPermission, pushSupported, subscribeThisDevice } from './push';

const DEVICE_KEY = 'vigil.push-device';

function usePushState() {
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [permission, setPermission] = useState(pushPermission());
  const refresh = () => {
    setPermission(pushPermission());
    void currentSubscription().then((s) => setEndpoint(s?.endpoint ?? null));
  };
  useEffect(refresh, []);
  return { endpoint, permission, refresh };
}

function PushCard() {
  const subs = usePushSubscriptions();
  const state = usePushState();
  const [thisId, setThisId] = useState(() => localStorage.getItem(DEVICE_KEY));
  const registered = Boolean(state.endpoint && thisId && subs.data?.some((s) => s.id === thisId));
  const enable = useAction(
    async () => {
      const { publicKey } = await oc.pushConfig();
      const sub = await subscribeThisDevice(publicKey);
      return oc.subscribePush({ ...sub, name: deviceName() });
    },
    {
      invalidate: [[OC]],
      success: (r) => (r.created ? `Pages will now reach ${r.name}` : `${r.name} is receiving pages`),
      onSuccess: (r) => {
        localStorage.setItem(DEVICE_KEY, r.id);
        setThisId(r.id);
        state.refresh();
      },
      onError: () => state.refresh(),
    },
  );
  const disable = useAction(
    async () => {
      const sub = await currentSubscription();
      if (sub) {
        await oc.unsubscribePush(sub.endpoint).catch(() => undefined);
        await sub.unsubscribe();
      }
      return true;
    },
    {
      invalidate: [[OC]],
      success: 'This device no longer receives pages',
      onSuccess: () => {
        localStorage.removeItem(DEVICE_KEY);
        setThisId(null);
        state.refresh();
      },
    },
  );
  const test = useAction(() => oc.testPush(), {
    onSuccess: (r) => {
      const failed = r.results.filter((x) => !x.ok);
      if (!r.results.length) toast.error('No devices to test');
      else if (failed.length) toast.error(`${failed.length} of ${r.results.length} failed: ${failed[0]!.error}`);
      else toast.success(`Test page sent to ${r.results.length} device${r.results.length === 1 ? '' : 's'}`);
    },
  });
  const remove = useAction((id: string) => api.deleteContactMethod(id), { invalidate: [[OC]], success: 'Device removed' });
  const supported = pushSupported();
  return (
    <SectionCard
      title="Push to this device"
      icon={<Smartphone />}
      description="Install Opsvorn as an app (Add to Home Screen / Install) and get pages as notifications with an Acknowledge button, no third-party app."
      actions={
        subs.data?.length ? (
          <Button size="xs" icon={<Send />} loading={test.isPending} onClick={() => test.mutate()}>
            Send test page
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        <div
          className={clsx(
            'flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3',
            registered ? 'border-emerald-500/25 bg-emerald-500/[0.06]' : 'border-zinc-800 bg-zinc-900/60',
          )}
        >
          <MonitorSmartphone className={clsx('size-5', registered ? 'text-emerald-300' : 'text-zinc-500')} />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-zinc-100">
              {deviceName()}
              {isInstalled() && (
                <Badge tone="accent" className="ml-2">
                  Installed app
                </Badge>
              )}
            </div>
            <div className="text-xs text-zinc-400">
              {!supported
                ? 'This browser cannot receive push here. Use HTTPS (or localhost) in a current browser; on iPhone, add Opsvorn to the Home Screen first.'
                : state.permission === 'denied'
                  ? 'Notifications are blocked for this site. Allow them in the browser’s site settings, then enable.'
                  : registered
                    ? 'Pages, reminders and resolutions reach this device.'
                    : 'This device is not receiving pages.'}
            </div>
          </div>
          {supported &&
            (registered ? (
              <Button size="sm" variant="ghost" loading={disable.isPending} onClick={() => disable.mutate()}>
                Turn off
              </Button>
            ) : (
              <Button size="sm" variant="primary" icon={<BellRing />} disabled={state.permission === 'denied'} loading={enable.isPending} onClick={() => enable.mutate()}>
                Enable push
              </Button>
            ))}
        </div>
        <QueryState query={subs}>
          {(list) =>
            list.length ? (
              <div>
                <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Your devices</div>
                <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
                  {list.map((d) => (
                    <li key={d.id} className="flex items-center gap-3 px-3 py-2 text-[13px]">
                      <Smartphone className="size-4 text-zinc-500" />
                      <span className="min-w-0 flex-1 truncate text-zinc-200">
                        {d.name}
                        {d.id === thisId && registered && <span className="ml-2 text-xs text-emerald-300">this device</span>}
                      </span>
                      <span className="hidden text-xs text-zinc-500 sm:inline">{d.endpointHost}</span>
                      <span className="text-xs text-zinc-500">added {relativeTime(d.createdAt)}</span>
                      {!d.enabled && <Badge tone="slate">paused</Badge>}
                      <Button
                        size="xs"
                        variant="ghost"
                        icon={<Trash2 />}
                        aria-label={`Remove ${d.name}`}
                        onClick={async () => {
                          if (await confirmDialog({ title: `Remove ${d.name}?`, message: 'It stops receiving pages.', confirmLabel: 'Remove', danger: true })) remove.mutate(d.id);
                        }}
                      />
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-zinc-500">
                  Devices are contact methods too: add them to your notification rules on your{' '}
                  <Link to="/profile" className="text-accent-300 hover:underline">
                    profile
                  </Link>{' '}
                  to choose when they are used.
                </p>
              </div>
            ) : (
              <Muted className="text-xs">No devices yet.</Muted>
            )
          }
        </QueryState>
      </div>
    </SectionCard>
  );
}

function HolidaysCard() {
  const admin = useCan('admin');
  const calendars = useCalendars();
  const schedules = useOcSchedules();
  const [calendar, setCalendar] = useState('');
  useEffect(() => {
    if (calendar || !calendars.data?.length || schedules.isPending) return;
    const used = (schedules.data ?? []).map((s) => s.holidayCalendar).find((c) => c && calendars.data.some((k) => k.id === c));
    setCalendar(used ?? calendars.data.find((c) => c.id === 'us')?.id ?? calendars.data[0]!.id);
  }, [calendar, calendars.data, schedules.isPending, schedules.data]);
  const range = useMemo(() => {
    const now = new Date();
    const end = new Date(now.getFullYear() + 1, now.getMonth(), now.getDate());
    const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return { from: iso(now), to: iso(end) };
  }, []);
  const holidays = useHolidays(calendar || null, range.from, range.to);
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  const [newCalendar, setNewCalendar] = useState('');
  const add = useAction(() => oc.addHoliday({ calendar: newCalendar.trim() || calendar, date, name: name.trim() }), {
    invalidate: [[OC]],
    success: 'Holiday added',
    onSuccess: (h) => {
      setDate('');
      setName('');
      setNewCalendar('');
      setCalendar(h.calendar);
    },
  });
  const remove = useAction((id: string) => oc.deleteHoliday(id), { invalidate: [[OC]], success: 'Holiday removed' });
  return (
    <SectionCard
      title="Holiday calendars"
      icon={<CalendarHeart />}
      description="A schedule's calendar shades holidays on its timeline and counts holiday hours separately in burden reports."
      actions={
        <div className="w-56">
          <Select
            inputSize="sm"
            value={calendar}
            onChange={(e) => setCalendar(e.target.value)}
            options={(calendars.data ?? []).map((c) => ({ value: c.id, label: c.builtin ? `${c.name} (${c.id})` : `${c.name} (custom)` }))}
          />
        </div>
      }
      bodyClassName="p-0"
    >
      <QueryState query={holidays}>
        {(list) =>
          list.length ? (
            <Table>
              <THead>
                <TH>Date</TH>
                <TH>Holiday</TH>
                <TH>Source</TH>
                <TH />
              </THead>
              <tbody>
                {list.map((h) => (
                  <TR key={`${h.date}-${h.name}`}>
                    <TD className="whitespace-nowrap text-zinc-300">
                      {formatDate(`${h.date}T12:00:00`)}
                      <span className="ml-2 text-xs text-zinc-500">{new Date(`${h.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' })}</span>
                    </TD>
                    <TD className="text-zinc-100">{h.name}</TD>
                    <TD>{h.custom ? <Badge tone="violet">custom</Badge> : <Badge tone="neutral">built in</Badge>}</TD>
                    <TD className="text-right">
                      {admin && h.custom && h.id && (
                        <Button size="xs" variant="ghost" icon={<Trash2 />} aria-label={`Remove ${h.name}`} loading={remove.isPending && remove.variables === h.id} onClick={() => remove.mutate(h.id!)} />
                      )}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<CalendarHeart />} title="No holidays in the next year" />
          )
        }
      </QueryState>
      {admin && (
        <div className="border-t border-zinc-800 px-4 py-3">
          <div className="grid items-end gap-3 md:grid-cols-[160px_1fr_200px_auto]">
            <Field label="Date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} inputSize="sm" />
            </Field>
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Company offsite, bridge day…" inputSize="sm" maxLength={120} />
            </Field>
            <Field label="Calendar">
              <Input value={newCalendar} onChange={(e) => setNewCalendar(e.target.value)} placeholder={calendar} inputSize="sm" maxLength={60} />
            </Field>
            <Button size="sm" icon={<Plus />} disabled={!date || !name.trim()} loading={add.isPending} onClick={() => add.mutate()}>
              Add holiday
            </Button>
          </div>
          <p className="mt-2 text-xs text-zinc-500">Leave the calendar blank to add the day to the one selected above; a new name starts a custom calendar schedules can use.</p>
        </div>
      )}
    </SectionCard>
  );
}

function SlackCard() {
  const q = useSlack(true);
  const [token, setToken] = useState('');
  const [apiBase, setApiBase] = useState('');
  useEffect(() => {
    if (q.data) {
      setToken(q.data.token ?? '');
      setApiBase(q.data.apiBase ?? '');
    }
  }, [q.data]);
  const save = useAction(() => oc.saveSlack({ botToken: token.trim() || null, apiBase: apiBase.trim() || null }), {
    invalidate: [[OC, 'slack']],
    success: 'Slack settings saved',
  });
  const sync = useAction(() => oc.syncSlack(), {
    invalidate: [[OC, 'slack']],
    onSuccess: (r) => {
      const failed = r.results.filter((x) => x.error);
      if (!r.results.length) toast.error('No schedule has a Slack user group yet');
      else if (failed.length) toast.error(`${failed.length} group${failed.length === 1 ? '' : 's'} failed: ${failed[0]!.error}`);
      else toast.success(`Synced ${r.results.length} user group${r.results.length === 1 ? '' : 's'}`);
    },
  });
  return (
    <SectionCard
      title="Slack user groups"
      icon={<UsersRound />}
      description="Keep a Slack @handle (like @payments-oncall) pointing at whoever is on call. Set the group on each schedule; Opsvorn updates it at every shift change."
      actions={
        q.data?.configured ? (
          <Button size="xs" icon={<RefreshCw />} loading={sync.isPending} onClick={() => sync.mutate()}>
            Sync now
          </Button>
        ) : undefined
      }
    >
      <QueryState query={q}>
        {(s) => (
          <div className="flex flex-col gap-4">
            <div className="grid items-end gap-3 md:grid-cols-[1fr_1fr_auto]">
              <Field label="Bot token" hint="Needs usergroups:write and users:read.email">
                <Input value={token} onChange={(e) => setToken(e.target.value)} placeholder="xoxb-…" autoComplete="off" spellCheck={false} />
              </Field>
              <Field label="API base" hint="Only for Slack-compatible test servers">
                <Input value={apiBase} onChange={(e) => setApiBase(e.target.value)} placeholder="https://slack.com/api" spellCheck={false} />
              </Field>
              <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
                Save
              </Button>
            </div>
            {s.schedules.length ? (
              <Table className="rounded-lg border border-zinc-800">
                <THead>
                  <TH>Schedule</TH>
                  <TH>User group</TH>
                  <TH>Members</TH>
                  <TH>Last sync</TH>
                </THead>
                <tbody>
                  {s.schedules.map((r) => (
                    <TR key={r.scheduleId}>
                      <TD>
                        <Link to={`/schedules/${r.scheduleId}`} className="text-zinc-100 hover:underline">
                          {r.scheduleName}
                        </Link>
                      </TD>
                      <TD className="font-mono text-xs text-zinc-400">{r.userGroupId}</TD>
                      <TD className="text-zinc-400">{r.members.length ? `${r.members.length} on call` : '—'}</TD>
                      <TD>
                        {r.error ? (
                          <Badge tone="rose" icon={<TriangleAlert />} title={r.error}>
                            {r.error.length > 40 ? `${r.error.slice(0, 40)}…` : r.error}
                          </Badge>
                        ) : r.syncedAt ? (
                          <Badge tone="emerald" icon={<Check />}>
                            {relativeTime(r.syncedAt)}
                          </Badge>
                        ) : (
                          <span className="text-xs text-zinc-500">{s.configured ? 'pending' : 'add a token'}</span>
                        )}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <Muted className="text-xs">No schedule has a Slack user group yet. Set one in a schedule’s on-call settings.</Muted>
            )}
          </div>
        )}
      </QueryState>
    </SectionCard>
  );
}

export default function SettingsPage() {
  useDocumentTitle('On-call settings');
  const admin = useCan('admin');
  return (
    <div className="flex flex-col gap-4">
      <PushCard />
      <HolidaysCard />
      {admin && <SlackCard />}
    </div>
  );
}
