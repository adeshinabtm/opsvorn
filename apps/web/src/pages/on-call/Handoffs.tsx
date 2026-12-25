import { clsx } from 'clsx';
import { AlertTriangle, ArrowRight, BellRing, CalendarClock, CircleDot, Eye, FileText, Moon, NotebookPen, Siren } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { EmptyState, QueryState, SectionCard, Stat, Table, TD, TH, THead, TR, Tabs } from '../../components/data';
import { Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { SeverityBadge } from '../../components/status';
import { Badge, Button } from '../../components/ui';
import { useUser } from '../../lib/auth';
import { formatDuration, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { OC, oc, useHandoff, useHandoffPreview, useHandoffs, type HandoffReport, type HandoffSummary } from './api';
import { formatRange, formatWhen, People, zoneLabel } from './common';

function StatLine({ stats }: { stats: HandoffSummary['stats'] }) {
  if (!stats) return <span className="text-zinc-600">—</span>;
  return (
    <span className="inline-flex items-center gap-2.5 text-xs text-zinc-400 tabular-nums">
      <span title="Alerts">
        <Siren className="mr-0.5 inline size-3 text-zinc-500" />
        {stats.alerts}
      </span>
      <span title="Pages">
        <BellRing className="mr-0.5 inline size-3 text-zinc-500" />
        {stats.pages}
      </span>
      <span title="Night pages" className={stats.nightPages ? 'text-violet-300' : undefined}>
        <Moon className="mr-0.5 inline size-3" />
        {stats.nightPages}
      </span>
      {stats.stillOpen > 0 && <Badge tone="amber">{stats.stillOpen} open</Badge>}
    </span>
  );
}

/** Notes for the next shift change of a schedule, saved as a draft and attached to the report. */
export function HandoffNotesEditor({ scheduleId, initial, boundaryAt, timezone }: { scheduleId: string; initial: string; boundaryAt: string; timezone: string }) {
  const [notes, setNotes] = useState(initial);
  const [preview, setPreview] = useState(false);
  useEffect(() => setNotes(initial), [initial]);
  const save = useAction(() => oc.saveDraft(scheduleId, notes), { invalidate: [[OC]], success: 'Handoff notes saved' });
  const dirty = notes !== initial;
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        rows={4}
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        placeholder="What should the next person know? Ongoing issues, flaky checks, things to watch…"
        maxLength={10_000}
        aria-label="Handoff notes"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-zinc-500">
          Sent with the report at {formatWhen(boundaryAt, timezone)} {zoneLabel(timezone, boundaryAt)}
        </span>
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="ghost" icon={<Eye />} onClick={() => setPreview(true)}>
            Preview
          </Button>
          <Button size="xs" variant={dirty ? 'primary' : 'secondary'} disabled={!dirty} loading={save.isPending} onClick={() => save.mutate()}>
            Save notes
          </Button>
        </div>
      </div>
      <HandoffPreviewModal scheduleId={preview ? scheduleId : null} onClose={() => setPreview(false)} />
    </div>
  );
}

export function HandoffPreviewModal({ scheduleId, onClose }: { scheduleId: string | null; onClose: () => void }) {
  const q = useHandoffPreview(scheduleId);
  return (
    <Modal open={Boolean(scheduleId)} onClose={onClose} size="xl" icon={<FileText />} title="Handoff report preview" description="What the incoming person will get at the next shift change, so far.">
      <QueryState query={q}>{(d) => <ReportBody report={d.report} />}</QueryState>
    </Modal>
  );
}

function ReportBody({ report, liveStatus }: { report: HandoffReport; liveStatus?: Record<string, string> }) {
  const tz = report.schedule.timezone;
  const s = report.stats;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Alerts" value={s.alerts} sub={`${s.acknowledged} acked · ${s.resolved} resolved`} icon={<Siren />} />
        <Stat label="Pages" value={s.pages} sub={s.nightPages ? `${s.nightPages} at night` : 'none at night'} icon={<BellRing />} tone={s.nightPages ? 'amber' : 'neutral'} />
        <Stat label="Still open" value={s.stillOpen} icon={<AlertTriangle />} tone={s.stillOpen ? 'rose' : 'emerald'} />
        <Stat label="Mean time to ack" value={formatDuration(s.mttaSeconds)} sub={`${s.incidents} incident${s.incidents === 1 ? '' : 's'}`} icon={<CircleDot />} />
      </div>
      <SectionCard title="Notes from the outgoing shift" icon={<NotebookPen />} description={report.notesBy ? `by ${report.notesBy}` : undefined}>
        {report.notes ? (
          <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-200">{report.notes}</p>
        ) : (
          <p className="text-[13px] text-zinc-500">No notes were left.</p>
        )}
      </SectionCard>
      {report.open.length > 0 && (
        <SectionCard title="Still open" description="Alerts the incoming shift inherits" icon={<AlertTriangle />} bodyClassName="p-0">
          <Table>
            <THead>
              <TH>Alert</TH>
              <TH>Service</TH>
              <TH>Opened</TH>
              <TH>Now</TH>
            </THead>
            <tbody>
              {report.open.map((a) => (
                <TR key={a.id}>
                  <TD>
                    <Link to={`/alerts/${a.id}`} className="flex items-center gap-2 hover:underline">
                      <SeverityBadge severity={a.severity as Severity} />
                      <span className="truncate text-zinc-100">{a.summary}</span>
                    </Link>
                  </TD>
                  <TD className="text-zinc-400">{a.service}</TD>
                  <TD className="text-zinc-400">{relativeTime(a.createdAt)}</TD>
                  <TD>
                    <Badge tone={(liveStatus?.[a.id] ?? a.status) === 'resolved' ? 'emerald' : (liveStatus?.[a.id] ?? a.status) === 'acknowledged' ? 'amber' : 'rose'}>
                      {liveStatus?.[a.id] ?? a.status}
                    </Badge>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </SectionCard>
      )}
      <SectionCard title="Alerts during the shift" icon={<Siren />} bodyClassName="p-0" description={formatRange(report.window.start, report.window.end, tz)}>
        {report.alerts.length ? (
          <Table>
            <THead>
              <TH>Alert</TH>
              <TH>Service</TH>
              <TH>Raised</TH>
              <TH>Acknowledged</TH>
              <TH>Status</TH>
            </THead>
            <tbody>
              {report.alerts.map((a) => (
                <TR key={a.id}>
                  <TD>
                    <Link to={`/alerts/${a.id}`} className="flex min-w-0 items-center gap-2 hover:underline">
                      <SeverityBadge severity={a.severity as Severity} />
                      <span className="truncate text-zinc-100">{a.summary}</span>
                      {a.paged && <BellRing className="size-3 shrink-0 text-amber-300" aria-label="Paged" />}
                      {a.night && <Moon className="size-3 shrink-0 text-violet-300" aria-label="At night" />}
                    </Link>
                  </TD>
                  <TD className="text-zinc-400">{a.service}</TD>
                  <TD className="whitespace-nowrap text-zinc-400">{formatWhen(a.createdAt, tz)}</TD>
                  <TD className="text-zinc-400">
                    {a.acknowledgedAt ? `${formatDuration((Date.parse(a.acknowledgedAt) - Date.parse(a.createdAt)) / 1000)}${a.acknowledgedBy ? ` by ${a.acknowledgedBy}` : ''}` : '—'}
                  </TD>
                  <TD>
                    <Badge tone={a.status === 'resolved' ? 'emerald' : a.status === 'acknowledged' ? 'amber' : 'rose'}>{liveStatus?.[a.id] ?? a.status}</Badge>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact icon={<Siren />} title="A quiet shift" description="No alerts on this schedule’s services." />
        )}
      </SectionCard>
      <div className="grid gap-4 lg:grid-cols-2">
        <SectionCard title="Incidents" icon={<Siren />} bodyClassName="p-0">
          {report.incidents.length ? (
            <ul className="divide-y divide-zinc-800/70">
              {report.incidents.map((i) => (
                <li key={i.id} className="flex items-center gap-2 px-4 py-2 text-[13px]">
                  <Link to={`/incidents/${i.key}`} className="font-mono text-xs text-accent-300 hover:underline">
                    {i.key}
                  </Link>
                  <span className="min-w-0 flex-1 truncate text-zinc-200">{i.title}</span>
                  <Badge tone={i.state === 'resolved' ? 'emerald' : 'rose'}>{i.state}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-4 py-3 text-[13px] text-zinc-500">No incidents.</p>
          )}
        </SectionCard>
        <SectionCard title="Coming up in the next shift" icon={<CalendarClock />} bodyClassName="p-0">
          {report.upcoming.gaps.length || report.upcoming.swaps.length ? (
            <ul className="divide-y divide-zinc-800/70 text-[13px]">
              {report.upcoming.gaps.map((g) => (
                <li key={g.start} className="flex items-center gap-2 px-4 py-2 text-rose-200">
                  <AlertTriangle className="size-3.5 text-rose-400" />
                  Nobody on call {formatRange(g.start, g.end, tz)}
                </li>
              ))}
              {report.upcoming.swaps.map((w) => (
                <li key={w.id} className="flex items-center gap-2 px-4 py-2 text-zinc-300">
                  <Badge tone={w.status === 'accepted' ? 'emerald' : 'amber'}>{w.kind}</Badge>
                  <span className="truncate">
                    {w.requester ?? 'Someone'}
                    {w.acceptedBy ? ` → ${w.acceptedBy}` : ' (waiting)'} · {formatRange(w.startAt, w.endAt, tz)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-4 py-3 text-[13px] text-zinc-500">No gaps or pending swaps.</p>
          )}
        </SectionCard>
      </div>
    </div>
  );
}

export function HandoffDetailPage() {
  const { id } = useParams();
  const me = useUser();
  const q = useHandoff(id);
  useDocumentTitle(q.data ? `Handoff · ${q.data.scheduleName}` : 'Handoff');
  const read = useAction((hid: string) => oc.markRead(hid), { invalidate: [[OC]], silent: true });
  const attempted = useRef<string | null>(null);
  const incoming = Boolean(q.data?.incoming.some((p) => p.id === me.id));
  const unread = Boolean(q.data && !q.data.readAt);
  const { mutate } = read;
  useEffect(() => {
    // Opening a report addressed to you marks it read, once per handoff.
    if (!id || !incoming || !unread || attempted.current === id) return;
    attempted.current = id;
    mutate(id);
  }, [id, incoming, unread, mutate]);
  return (
    <QueryState query={q}>
      {(h) => (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-zinc-800 bg-gradient-to-br from-zinc-900 to-zinc-950 px-5 py-4">
            <div className="min-w-0">
              <div className="text-xs text-zinc-500">
                <Link to="/on-call/handoffs" className="hover:text-zinc-300">
                  Handoffs
                </Link>{' '}
                /{' '}
                <Link to={`/schedules/${h.scheduleId}`} className="hover:text-zinc-300">
                  {h.scheduleName}
                </Link>
              </div>
              <h2 className="mt-1 text-lg font-semibold text-zinc-50">
                Shift change {formatWhen(h.boundaryAt, h.timezone)} <span className="text-sm font-normal text-zinc-500">{zoneLabel(h.timezone, h.boundaryAt)}</span>
              </h2>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[13px]">
                <People people={h.outgoing} empty="Nobody" />
                <ArrowRight className="size-4 text-zinc-500" />
                <People people={h.incoming} empty="Nobody (gap)" />
              </div>
            </div>
            <div className="flex flex-col items-end gap-1 text-xs text-zinc-500">
              <Badge tone={h.readAt ? 'emerald' : 'amber'}>{h.readAt ? `Read${h.readBy ? ` by ${h.readBy}` : ''}` : 'Unread'}</Badge>
              {h.deliveredAt && <span>Delivered {relativeTime(h.deliveredAt)}</span>}
              {h.report.incomingUntil && <span>Next shift until {formatWhen(h.report.incomingUntil, h.timezone)}</span>}
            </div>
          </div>
          <ReportBody report={h.report} liveStatus={h.liveStatus} />
        </div>
      )}
    </QueryState>
  );
}

export default function HandoffsPage() {
  useDocumentTitle('Handoffs');
  const navigate = useNavigate();
  const [scope, setScope] = useState<'mine' | 'all'>('mine');
  const q = useHandoffs({ scope, limit: 100 });
  return (
    <>
      <div className="mb-4 flex items-center justify-between gap-3">
        <Tabs<'mine' | 'all'>
          value={scope}
          onChange={setScope}
          tabs={[
            { value: 'mine', label: 'My handoffs' },
            { value: 'all', label: 'All schedules' },
          ]}
        />
        <p className="hidden text-xs text-zinc-500 md:block">Reports are sent to the incoming person at every shift change of schedules with handoff reports on.</p>
      </div>
      <QueryState query={q}>
        {(list) =>
          list.length ? (
            <SectionCard title={`${list.length} handoff${list.length === 1 ? '' : 's'}`} bodyClassName="p-0">
              <Table>
                <THead>
                  <TH>Schedule</TH>
                  <TH>Shift change</TH>
                  <TH>Outgoing → incoming</TH>
                  <TH>Shift summary</TH>
                  <TH priority={3}>Notes</TH>
                  <TH />
                </THead>
                <tbody>
                  {list.map((h) => (
                    <TR key={h.id} onClick={() => navigate(`/on-call/handoffs/${h.id}`)}>
                      <TD className="whitespace-nowrap font-medium text-zinc-100">
                        <span className="flex items-center gap-2">
                          <span className={clsx('size-1.5 rounded-full', h.readAt ? 'bg-transparent' : 'bg-accent-400')} aria-label={h.readAt ? undefined : 'Unread'} />
                          {h.scheduleName}
                        </span>
                      </TD>
                      <TD className="whitespace-nowrap text-zinc-400">
                        {formatWhen(h.boundaryAt, h.timezone)} <span className="text-zinc-600">{relativeTime(h.boundaryAt)}</span>
                      </TD>
                      <TD>
                        <span className="flex items-center gap-1.5 text-[13px]">
                          <People people={h.outgoing} max={2} />
                          <ArrowRight className="size-3.5 shrink-0 text-zinc-600" />
                          <People people={h.incoming} max={2} empty="gap" />
                        </span>
                      </TD>
                      <TD>
                        <StatLine stats={h.stats} />
                      </TD>
                      <TD priority={3} className="max-w-[180px] truncate text-xs text-zinc-400" title={h.notes || undefined}>
                        {h.notes || <span className="text-zinc-600">—</span>}
                      </TD>
                      <TD className="w-px text-right whitespace-nowrap">
                        {h.direction && <Badge tone={h.direction === 'incoming' ? 'sky' : 'neutral'}>{h.direction === 'incoming' ? 'To you' : 'From you'}</Badge>}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </SectionCard>
          ) : (
            <SectionCard title="No handoffs yet" bodyClassName="p-0">
              <EmptyState
                compact
                icon={<FileText />}
                title="Reports appear at shift changes"
                description="Each time a rotation hands over, Opsvorn sends the incoming person a report: alerts and pages of the past shift, what is still open, notes, and gaps or swaps coming up."
              />
            </SectionCard>
          )
        }
      </QueryState>
    </>
  );
}
