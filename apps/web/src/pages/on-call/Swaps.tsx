import { clsx } from 'clsx';
import { ArrowLeftRight, Check, Clock, Hand, HandHelping, Inbox, Plus, Send, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, QueryState, SectionCard, Tabs } from '../../components/data';
import { Field, Input, SegmentedControl, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Avatar, Badge, Button } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { fromZonedInput, relativeTime, toZonedInput } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { OC, oc, useCandidates, useOcSchedule, useOcSchedules, useSwaps, type SwapKind, type SwapView } from './api';
import { durationBetween, formatRange, SwapKindBadge, SwapStatusBadge, swapHeadline, zoneLabel } from './common';

export interface SwapDraft {
  scheduleId?: string;
  kind?: SwapKind;
  startAt?: string;
  endAt?: string;
  targetUserId?: string;
}

const KINDS: Array<{ value: SwapKind; label: string; icon: ReactNode; help: string }> = [
  { value: 'cover', label: 'Ask for cover', icon: <HandHelping />, help: 'Someone takes (part of) your shift. The first teammate to accept gets it.' },
  { value: 'swap', label: 'Swap shifts', icon: <ArrowLeftRight />, help: 'Trade one of your shifts for one of a teammate’s.' },
  { value: 'offer', label: 'Take a shift', icon: <Hand />, help: 'Offer to take a teammate’s shift; they confirm.' },
];

/** Files a cover, swap or offer request. Every field can be prefilled from where it was opened. */
export function SwapRequestModal({ open, onClose, draft }: { open: boolean; onClose: () => void; draft?: SwapDraft }) {
  const me = useUser();
  const schedules = useOcSchedules();
  const [kind, setKind] = useState<SwapKind>('cover');
  const [scheduleId, setScheduleId] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [target, setTarget] = useState('');
  const [counterStart, setCounterStart] = useState('');
  const [counterEnd, setCounterEnd] = useState('');
  const [picked, setPicked] = useState<string[] | null>(null);
  const [note, setNote] = useState('');

  const list = schedules.data ?? [];
  const schedule = list.find((s) => s.id === scheduleId);
  const tz = schedule?.timezone ?? me.timezone ?? 'UTC';
  const detail = useOcSchedule(scheduleId || undefined);

  useEffect(() => {
    if (!open) return;
    setKind(draft?.kind ?? 'cover');
    setScheduleId(draft?.scheduleId ?? '');
    setTarget(draft?.targetUserId ?? '');
    setCounterStart('');
    setCounterEnd('');
    setPicked(null);
    setNote('');
  }, [open, draft]);

  // Start/end are shown in the schedule's zone, so re-derive them once the zone is known.
  useEffect(() => {
    if (!open) return;
    setStart(draft?.startAt ? toZonedInput(draft.startAt, tz) : '');
    setEnd(draft?.endAt ? toZonedInput(draft.endAt, tz) : '');
  }, [open, draft, tz]);

  useEffect(() => {
    if (!scheduleId && list.length && open) {
      const mine = list.find((s) => s.layers.some((l) => !l.shadow && l.participants.includes(me.id)));
      setScheduleId((mine ?? list[0]!).id);
    }
  }, [list, scheduleId, open, me.id]);

  const startIso = fromZonedInput(start, tz);
  const endIso = fromZonedInput(end, tz);
  const rangeOk = Boolean(startIso && endIso && endIso > startIso);
  const candidateQuery = kind === 'cover' && scheduleId && rangeOk ? { scheduleId, startAt: startIso!, endAt: endIso!, exclude: me.id } : null;
  const candidates = useCandidates(candidateQuery);
  const people = (detail.data?.participants ?? []).filter((p) => p.id !== me.id);
  const chosen = picked ?? (candidates.data ?? []).filter((c) => c.available).map((c) => c.id);

  const submit = useAction(
    () =>
      oc.createSwap({
        scheduleId,
        kind,
        startAt: startIso!,
        endAt: endIso!,
        ...(kind === 'swap' ? { counterStartAt: fromZonedInput(counterStart, tz) ?? undefined, counterEndAt: fromZonedInput(counterEnd, tz) ?? undefined } : {}),
        ...(kind !== 'cover' && target ? { targetUserId: target } : {}),
        ...(kind === 'cover' && picked ? { candidateIds: picked } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    {
      invalidate: [[OC], ['schedule']],
      success: (w) => `Request sent to ${w.candidates.length === 1 ? w.candidates[0]!.name : `${w.candidates.length} people`}`,
      onSuccess: onClose,
    },
  );

  const valid = Boolean(scheduleId && rangeOk && (kind === 'cover' ? chosen.length > 0 || picked === null : target) && (kind !== 'swap' || (counterStart && counterEnd)));

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<HandHelping />}
      title="New shift request"
      description="Teammates get a page-style notice and can answer from My on-call, Slack, or the push notification."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Send />} disabled={!valid} loading={submit.isPending} onClick={() => submit.mutate()}>
            Send request
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <SegmentedControl value={kind} onChange={(k) => setKind(k)} options={KINDS.map((k) => ({ value: k.value, label: k.label, icon: k.icon }))} />
        <p className="-mt-2 text-xs text-zinc-500">{KINDS.find((k) => k.value === kind)!.help}</p>
        <Field label="Schedule" required>
          <Select value={scheduleId} onChange={(e) => setScheduleId(e.target.value)} options={list.map((s) => ({ value: s.id, label: s.name }))} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={kind === 'offer' ? 'Their shift starts' : 'From'} required hint={`Times in ${tz} (${zoneLabel(tz)})`}>
            <Input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label="Until" required error={start && end && !rangeOk ? 'Must end after it starts' : undefined}>
            <Input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
          </Field>
        </div>
        {kind !== 'cover' && (
          <Field label={kind === 'swap' ? 'Swap with' : 'Whose shift'} required>
            <Select value={target} onChange={(e) => setTarget(e.target.value)} placeholder="Choose a teammate…" options={people.map((p) => ({ value: p.id, label: p.name }))} />
          </Field>
        )}
        {kind === 'swap' && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Their shift you take: from" required>
              <Input type="datetime-local" value={counterStart} onChange={(e) => setCounterStart(e.target.value)} />
            </Field>
            <Field label="Until" required>
              <Input type="datetime-local" value={counterEnd} onChange={(e) => setCounterEnd(e.target.value)} />
            </Field>
          </div>
        )}
        {kind === 'cover' && (
          <Field
            label="Who to ask"
            hint="Least loaded first. Busy means already on call for part of the range."
            aside={
              candidates.data?.length ? (
                <button type="button" className="cursor-pointer text-[11px] text-accent-300 hover:text-accent-200" onClick={() => setPicked(null)}>
                  Everyone available
                </button>
              ) : null
            }
          >
            {!candidateQuery ? (
              <p className="rounded-md border border-dashed border-zinc-800 px-3 py-3 text-xs text-zinc-500">Pick a schedule and a time range to see who can cover.</p>
            ) : candidates.isLoading ? (
              <p className="px-1 py-2 text-xs text-zinc-500">Checking the rotation…</p>
            ) : !candidates.data?.length ? (
              <p className="rounded-md border border-dashed border-zinc-800 px-3 py-3 text-xs text-zinc-500">Nobody else is in this rotation.</p>
            ) : (
              <div className="grid max-h-52 gap-1 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/40 p-1.5 sm:grid-cols-2">
                {candidates.data.map((c) => {
                  const on = chosen.includes(c.id);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setPicked(on ? chosen.filter((x) => x !== c.id) : [...chosen, c.id])}
                      className={clsx(
                        'flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-left transition-colors',
                        on ? 'border-accent-500/50 bg-accent-500/10' : 'border-transparent hover:bg-zinc-800/60',
                      )}
                    >
                      <Avatar name={c.name} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-zinc-100">{c.name}</span>
                        <span className="block text-[11px] text-zinc-500">{c.loadHours} h on call ±30d</span>
                      </span>
                      {c.onTimeOff ? <Badge tone="amber">Time off</Badge> : c.busy ? <Badge tone="neutral">Busy</Badge> : <Badge tone="emerald">Free</Badge>}
                      {on && <Check className="size-3.5 text-accent-300" />}
                    </button>
                  );
                })}
              </div>
            )}
          </Field>
        )}
        <Field label="Note">
          <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Context for whoever picks this up (optional)" maxLength={500} />
        </Field>
      </div>
    </Modal>
  );
}

/** One request as a card, with the actions the reader can take. */
export function SwapCard({ w, highlight, compact }: { w: SwapView; highlight?: boolean; compact?: boolean }) {
  const me = useUser();
  const isCandidate = w.candidateIds.includes(me.id) && !w.declinedBy.includes(me.id);
  const canAnswer = w.status === 'requested' && isCandidate && w.requesterId !== me.id;
  const canCancel = w.status === 'requested' && w.requesterId === me.id;
  const opts = { invalidate: [[OC], ['schedule'], ['schedules']] };
  const accept = useAction(() => oc.swapAction(w.id, 'accept'), { ...opts, success: 'Accepted: the shift is yours' });
  const decline = useAction(() => oc.swapAction(w.id, 'decline'), { ...opts, success: 'Declined' });
  const cancel = useAction(() => oc.swapAction(w.id, 'cancel'), { ...opts, success: 'Request cancelled' });
  return (
    <div
      id={`swap-${w.id}`}
      className={clsx(
        'rounded-lg border bg-zinc-900/60 px-3.5 py-3 transition-colors',
        highlight ? 'border-accent-500/60 ring-2 ring-accent-500/20' : 'border-zinc-800',
      )}
    >
      <div className={clsx('flex items-start gap-x-3 gap-y-2', compact ? 'flex-col' : 'flex-wrap')}>
        <div className={clsx('flex min-w-0 flex-1 items-start gap-3', compact && 'w-full')}>
          <Avatar name={w.requesterName ?? '?'} size={compact ? 'sm' : 'md'} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[13px] font-medium text-zinc-100">{swapHeadline(w, me.id)}</span>
              <SwapKindBadge kind={w.kind} />
              <SwapStatusBadge status={w.status} />
            </div>
            <div className="mt-1 text-xs text-zinc-400">
              <Link to={`/schedules/${w.scheduleId}`} className="text-zinc-300 hover:text-zinc-100 hover:underline">
                {w.scheduleName ?? 'Schedule'}
              </Link>
              <span className="mx-1.5 text-zinc-700">·</span>
              {formatRange(w.startAt, w.endAt, w.timezone)} <span className="text-zinc-600">({durationBetween(w.startAt, w.endAt)}, {zoneLabel(w.timezone, w.startAt)})</span>
            </div>
            {w.kind === 'swap' && w.counterStartAt && w.counterEndAt && (
              <div className="mt-0.5 text-xs text-zinc-400">
                <ArrowLeftRight className="mr-1 inline size-3 text-violet-300" />
                in exchange for {formatRange(w.counterStartAt, w.counterEndAt, w.timezone)}
              </div>
            )}
            {w.note && !compact && <p className="mt-1.5 rounded-md bg-zinc-950/50 px-2 py-1 text-xs whitespace-pre-wrap text-zinc-300">“{w.note}”</p>}
            {!compact && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                <span>Asked</span>
                {w.candidates.map((c) => (
                  <span
                    key={c.id}
                    className={clsx(
                      'rounded px-1.5 py-0.5 ring-1 ring-inset',
                      c.id === w.acceptedBy ? 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/25' : c.declined ? 'text-zinc-600 line-through ring-zinc-800' : 'text-zinc-300 ring-zinc-700/70',
                    )}
                  >
                    {c.id === me.id ? 'you' : c.name}
                  </span>
                ))}
                <span className="ml-1 inline-flex items-center gap-1">
                  <Clock className="size-3" />
                  {w.status === 'requested' ? `expires ${relativeTime(w.expiresAt)}` : w.respondedAt ? `${w.status} ${relativeTime(w.respondedAt)}` : `updated ${relativeTime(w.updatedAt)}`}
                </span>
              </div>
            )}
          </div>
        </div>
        {(canAnswer || canCancel) && (
          <div className={clsx('flex shrink-0 items-center gap-1.5', compact && 'self-end')}>
            {canAnswer && (
              <>
                <Button size="sm" variant="ghost" icon={<X />} loading={decline.isPending} onClick={() => decline.mutate()}>
                  Decline
                </Button>
                <Button size="sm" variant="success" icon={<Check />} loading={accept.isPending} onClick={() => accept.mutate()}>
                  Accept
                </Button>
              </>
            )}
            {canCancel && (
              <Button size="sm" variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate()}>
                Cancel request
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

type Tab = 'inbox' | 'mine' | 'all';

export default function SwapsPage() {
  useDocumentTitle('Swaps & cover');
  const me = useUser();
  const [params, setParams] = useSearchParams();
  const focus = params.get('request');
  const [tab, setTab] = useState<Tab>('inbox');
  const [status, setStatus] = useState('requested');
  const [creating, setCreating] = useState(false);
  const canRequest = useCan('responder');
  const mine = useSwaps({ scope: 'mine', limit: 200 });
  const all = useSwaps({ scope: 'all', status: status || undefined, limit: 200 });

  const inbox = useMemo(
    () => (mine.data ?? []).filter((w) => w.requesterId !== me.id && w.candidateIds.includes(me.id) && (w.status !== 'requested' || !w.declinedBy.includes(me.id))),
    [mine.data, me.id],
  );
  const outbox = useMemo(() => (mine.data ?? []).filter((w) => w.requesterId === me.id), [mine.data, me.id]);
  const waiting = inbox.filter((w) => w.status === 'requested').length;

  // Deep links from notices (?request=<id>) open the tab that contains the request.
  useEffect(() => {
    if (!focus || !mine.data) return;
    const hit = mine.data.find((w) => w.id === focus);
    if (hit) setTab(hit.requesterId === me.id ? 'mine' : 'inbox');
    else setTab('all');
    const t = setTimeout(() => document.getElementById(`swap-${focus}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 150);
    return () => clearTimeout(t);
  }, [focus, mine.data, me.id]);

  const rows = tab === 'inbox' ? inbox : tab === 'mine' ? outbox : (all.data ?? []);
  const sorted = [...rows].sort((a, b) => Number(b.status === 'requested') - Number(a.status === 'requested') || b.createdAt.localeCompare(a.createdAt));

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Tabs<Tab>
          value={tab}
          onChange={(t) => {
            setTab(t);
            if (focus) setParams({}, { replace: true });
          }}
          tabs={[
            { value: 'inbox', label: 'Needs my answer', count: waiting, icon: <Inbox /> },
            { value: 'mine', label: 'My requests', count: outbox.filter((w) => w.status === 'requested').length },
            { value: 'all', label: 'All requests' },
          ]}
        />
        <div className="flex items-center gap-2">
          {tab === 'all' && (
            <Select
              inputSize="sm"
              aria-label="Status"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              options={[
                { value: 'requested', label: 'Waiting' },
                { value: 'accepted', label: 'Accepted' },
                { value: 'declined,expired,cancelled', label: 'Closed' },
                { value: '', label: 'Any status' },
              ]}
            />
          )}
          {canRequest && (
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
              New request
            </Button>
          )}
        </div>
      </div>
      <QueryState query={tab === 'all' ? all : mine}>
        {() =>
          sorted.length ? (
            <div className="flex flex-col gap-2">
              {sorted.map((w) => (
                <SwapCard key={w.id} w={w} highlight={w.id === focus} />
              ))}
            </div>
          ) : (
            <SectionCard title={tab === 'inbox' ? 'Nothing needs your answer' : tab === 'mine' ? 'No requests yet' : 'No requests'} bodyClassName="p-0">
              <EmptyState
                compact
                icon={<HandHelping />}
                title={tab === 'inbox' ? 'You are all caught up' : 'Need a hand with a shift?'}
                description="Ask for cover, propose a swap, or offer to take a teammate’s shift. Accepted requests become schedule overrides automatically."
                action={
                  canRequest && (
                    <Button size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
                      New request
                    </Button>
                  )
                }
              />
            </SectionCard>
          )
        }
      </QueryState>
      <SwapRequestModal open={creating} onClose={() => setCreating(false)} />
    </>
  );
}
