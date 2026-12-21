import { clsx } from 'clsx';
import { CalendarOff, Check, HandHelping, Plane, Plus, ShieldCheck, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR, Tabs } from '../../components/data';
import { Field, Input, MultiSelect, Select } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Avatar, Badge, Button } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { browserTimezone, formatDate, fromZonedInput, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle, useUsers } from '../../lib/hooks';
import { OC, oc, useProposals, useTimeOff, type Proposal, type TimeOff } from './api';
import { durationBetween, formatRange } from './common';

function dayInput(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function NewTimeOff({ onCreated }: { onCreated: (t: TimeOff) => void }) {
  const me = useUser();
  const admin = useCan('admin');
  const canAdd = useCan('responder');
  const users = useUsers();
  const tz = me.timezone || browserTimezone();
  const [who, setWho] = useState<string[]>(() => [me.id]);
  const [from, setFrom] = useState(dayInput(7));
  const [to, setTo] = useState(dayInput(11));
  const [note, setNote] = useState('');
  const startAt = fromZonedInput(`${from}T00:00`, tz);
  const endAt = to ? fromZonedInput(`${to}T00:00`, tz) : null;
  // The end date is inclusive: time off runs until midnight after it.
  const endExclusive = endAt ? new Date(Date.parse(endAt) + 86_400_000).toISOString() : null;
  const ok = Boolean(startAt && endExclusive && endExclusive > startAt);
  const create = useAction(() => oc.createTimeOff({ ...(who[0] && who[0] !== me.id ? { userId: who[0] } : {}), startAt: startAt!, endAt: endExclusive!, ...(note.trim() ? { note: note.trim() } : {}) }), {
    invalidate: [[OC], ['schedule']],
    success: 'Time off added',
    onSuccess: (t) => {
      setNote('');
      onCreated(t);
    },
  });
  return (
    <SectionCard title="Add time off" icon={<Plane />} description="Opsvorn finds the shifts it overlaps and proposes who should cover them.">
      <div className="grid items-end gap-3 md:grid-cols-[repeat(auto-fit,minmax(150px,1fr))]">
        {admin && (
          <Field label="Person">
            <MultiSelect single value={who} onChange={setWho} placeholder={`Me (${me.name})`} options={(users.data ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }))} />
          </Field>
        )}
        <Field label="First day">
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="Last day" error={from && to && !ok ? 'Ends before it starts' : undefined}>
          <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <Field label="Note">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Vacation, conference…" maxLength={500} />
        </Field>
        <Button variant="primary" icon={<Plus />} disabled={!ok || !canAdd} loading={create.isPending} onClick={() => create.mutate()}>
          Add
        </Button>
      </div>
      {!canAdd && <p className="mt-2 text-xs text-zinc-500">Adding time off needs the responder role.</p>}
    </SectionCard>
  );
}

function ProposalRow({ p, pick, onPick }: { p: Proposal; pick: string; onPick: (id: string) => void }) {
  return (
    <div className={clsx('rounded-lg border px-3 py-2.5', p.covered ? 'border-emerald-500/25 bg-emerald-500/[0.04]' : 'border-zinc-800 bg-zinc-900/60')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <Link to={`/schedules/${p.scheduleId}`} className="text-[13px] font-medium text-zinc-100 hover:underline">
            {p.scheduleName}
          </Link>
          <div className="text-xs text-zinc-400">
            {formatRange(p.start, p.end, p.timezone)} <span className="text-zinc-600">({durationBetween(p.start, p.end)})</span>
          </div>
        </div>
        {p.covered ? (
          <Badge tone="emerald" icon={<Check />}>
            Already covered
          </Badge>
        ) : (
          <div className="w-56">
            <Select
              inputSize="sm"
              value={pick}
              onChange={(e) => onPick(e.target.value)}
              placeholder="Nobody (leave a gap)"
              options={p.alternatives.map((a) => ({ value: a.id, label: `${a.name} · ${a.loadHours} h${a.available ? '' : ' · busy'}` }))}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function ProposalsDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const admin = useCan('admin');
  const q = useProposals(id);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const key = (p: Proposal) => `${p.scheduleId}|${p.start}`;
  useEffect(() => {
    if (!q.data) return;
    setPicks(Object.fromEntries(q.data.proposals.filter((p) => !p.covered && p.replacement).map((p) => [key(p), p.replacement!.id])));
  }, [q.data]);
  const open = (q.data?.proposals ?? []).filter((p) => !p.covered);
  const chosen = open.filter((p) => picks[key(p)]).map((p) => ({ scheduleId: p.scheduleId, start: p.start, end: p.end, userId: picks[key(p)]! }));
  const apply = useAction((mode: 'overrides' | 'requests') => oc.applyTimeOff(id!, { mode, picks: chosen }), {
    invalidate: [[OC], ['schedule'], ['schedules']],
    success: (r, mode) => (mode === 'overrides' ? `${r.created.length} override${r.created.length === 1 ? '' : 's'} created` : `${r.created.length} cover request${r.created.length === 1 ? '' : 's'} sent`),
    onSuccess: onClose,
  });
  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      title="Cover for time off"
      description={q.data ? `${q.data.timeOff.userName ?? 'Someone'} · ${formatRange(q.data.timeOff.startAt, q.data.timeOff.endAt)}` : undefined}
      footer={
        open.length ? (
          <>
            <Button variant="secondary" icon={<HandHelping />} disabled={!chosen.length} loading={apply.isPending && apply.variables === 'requests'} onClick={() => apply.mutate('requests')}>
              Ask them ({chosen.length})
            </Button>
            {admin && (
              <Button variant="primary" icon={<ShieldCheck />} disabled={!chosen.length} loading={apply.isPending && apply.variables === 'overrides'} onClick={() => apply.mutate('overrides')}>
                Create overrides
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      <QueryState query={q}>
        {(d) =>
          d.proposals.length ? (
            <div className="flex flex-col gap-2">
              <p className="mb-1 text-xs leading-relaxed text-zinc-400">
                {open.length
                  ? `${open.length} shift${open.length === 1 ? '' : 's'} need cover. Suggestions favour the least loaded teammate who is free; change any of them.`
                  : 'Every overlapping shift is covered.'}{' '}
                {admin ? 'Ask sends cover requests the replacement must accept; overrides take effect right away.' : 'Each replacement gets a cover request to accept.'}
              </p>
              {d.proposals.map((p) => (
                <ProposalRow key={key(p)} p={p} pick={picks[key(p)] ?? ''} onPick={(v) => setPicks((x) => ({ ...x, [key(p)]: v }))} />
              ))}
            </div>
          ) : (
            <EmptyState compact icon={<Check />} title="No shifts affected" description="This time off does not overlap any on-call shift." />
          )
        }
      </QueryState>
    </Drawer>
  );
}

export default function TimeOffPage() {
  useDocumentTitle('Time off');
  const me = useUser();
  const admin = useCan('admin');
  const [params, setParams] = useSearchParams();
  const [scope, setScope] = useState<'mine' | 'all'>('mine');
  const [picked, setPicked] = useState(false);
  const [since] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString());
  const q = useTimeOff({ scope, from: since });
  const focus = params.get('id');
  // Open on Everyone when you have nothing planned, or when the linked entry is someone else's.
  useEffect(() => {
    if (picked || scope !== 'mine' || !q.data || q.isPlaceholderData) return;
    if (!q.data.length || (focus && !q.data.some((t) => t.id === focus))) setScope('all');
  }, [picked, scope, q.data, q.isPlaceholderData, focus]);
  const remove = useAction((id: string) => oc.deleteTimeOff(id), { invalidate: [[OC], ['schedule']], success: 'Time off removed' });
  const rows = useMemo(() => [...(q.data ?? [])].sort((a, b) => a.startAt.localeCompare(b.startAt)), [q.data]);
  const now = Date.now();
  return (
    <div className="flex flex-col gap-4">
      <NewTimeOff onCreated={(t) => setParams({ id: t.id })} />
      <div className="flex items-center justify-between">
        <Tabs<'mine' | 'all'>
          value={scope}
          onChange={(v) => {
            setPicked(true);
            setScope(v);
          }}
          tabs={[
            { value: 'mine', label: 'Mine' },
            { value: 'all', label: 'Everyone' },
          ]}
        />
      </div>
      <QueryState query={q}>
        {() =>
          rows.length ? (
            <SectionCard title="Time off" bodyClassName="p-0">
              <Table>
                <THead>
                  <TH>Person</TH>
                  <TH>When</TH>
                  <TH>Length</TH>
                  <TH>Note</TH>
                  <TH>Cover</TH>
                  <TH />
                </THead>
                <tbody>
                  {rows.map((t) => {
                    const past = Date.parse(t.endAt) < now;
                    const mine = t.userId === me.id;
                    return (
                      <TR key={t.id} selected={t.id === focus}>
                        <TD>
                          <span className="flex items-center gap-2">
                            <Avatar name={t.userName ?? '?'} size="xs" />
                            <span className="text-zinc-100">{t.userName}</span>
                          </span>
                        </TD>
                        <TD className={clsx('whitespace-nowrap', past ? 'text-zinc-500' : 'text-zinc-300')}>
                          {formatDate(t.startAt)} → {formatDate(new Date(Date.parse(t.endAt) - 1).toISOString())}
                          <span className="ml-1.5 text-xs text-zinc-600">{past ? 'past' : relativeTime(t.startAt)}</span>
                        </TD>
                        <TD className="text-zinc-400">{durationBetween(t.startAt, t.endAt)}</TD>
                        <TD className="max-w-[240px] truncate text-zinc-400">{t.note || '—'}</TD>
                        <TD>
                          {t.appliedAt ? (
                            <Badge tone="emerald" icon={<Check />}>
                              Arranged {relativeTime(t.appliedAt)}
                            </Badge>
                          ) : past ? (
                            <span className="text-xs text-zinc-600">—</span>
                          ) : (
                            <Button size="xs" variant="secondary" icon={<HandHelping />} onClick={() => setParams({ id: t.id })}>
                              Find cover
                            </Button>
                          )}
                        </TD>
                        <TD className="text-right">
                          {(mine || admin) && (
                            <Button
                              size="xs"
                              variant="ghost"
                              icon={<Trash2 />}
                              aria-label="Remove"
                              onClick={async () => {
                                if (await confirmDialog({ title: 'Remove this time off?', message: 'Overrides or requests already made for it stay as they are.', confirmLabel: 'Remove', danger: true }))
                                  remove.mutate(t.id);
                              }}
                            />
                          )}
                        </TD>
                      </TR>
                    );
                  })}
                </tbody>
              </Table>
            </SectionCard>
          ) : (
            <SectionCard title="Time off" bodyClassName="p-0">
              <EmptyState compact icon={<CalendarOff />} title="No time off planned" description="Add vacations and days off above; they show on schedule timelines and Opsvorn warns when they clash with a shift." />
            </SectionCard>
          )
        }
      </QueryState>
      {rows.some((t) => !t.appliedAt && Date.parse(t.endAt) > now && t.userId === me.id) && (
        <p className="flex items-center gap-1.5 text-xs text-amber-300/90">
          <TriangleAlert className="size-3.5" />
          Time off that overlaps a shift is not covered until you arrange cover: use Find cover.
        </p>
      )}
      <ProposalsDrawer id={focus} onClose={() => setParams({}, { replace: true })} />
    </div>
  );
}
