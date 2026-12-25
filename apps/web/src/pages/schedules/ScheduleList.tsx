import { CalendarClock, CalendarDays, FileUp, Plus, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useCan, useUser } from '../../lib/auth';
import { useDocumentTitle, useOnCall } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Avatar, Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useOcSchedules } from '../on-call/api';
import { formatWhen, People, zoneLabel } from '../on-call/common';
import { rotationSummary, ScheduleFormModal } from './parts';

export default function ScheduleList() {
  useDocumentTitle('On-call schedules');
  const isAdmin = useCan('admin');
  const me = useUser();
  const navigate = useNavigate();
  const schedules = useOcSchedules();
  const oncall = useOnCall();
  const [createOpen, setCreateOpen] = useState(false);
  const byId = useMemo(() => new Map((oncall.data ?? []).map((o) => [o.scheduleId, o])), [oncall.data]);

  const list = schedules.data ?? [];

  return (
    <>
      <PageHeader
        title="On-call schedules"
        description="Rotations, handoffs and overrides that decide who gets paged."
        actions={
          isAdmin && (
            <>
              <ButtonLink to="/schedules/import" icon={<FileUp />}>Import on-call setup</ButtonLink>
              <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
                New schedule
              </Button>
            </>
          )
        }
      />
      {createOpen && <ScheduleFormModal open onClose={() => setCreateOpen(false)} />}

      {schedules.isLoading ? (
        <LoadingState />
      ) : schedules.error ? (
        <ErrorState error={schedules.error} onRetry={() => void schedules.refetch()} />
      ) : !list.length ? (
        <Card>
          <EmptyState
            icon={<CalendarClock />}
            title="No schedules yet"
            description="Create a rotation so alerts reach whoever is on call — weekly handoffs, follow-the-sun or business-hours only."
            action={
              isAdmin && (
                <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
                  New schedule
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <>
          <h2 className="mb-2.5 text-[13px] font-semibold text-zinc-200">On call now</h2>
          <div className="mb-6 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {list.map((s) => {
              const o = byId.get(s.id);
              const users = o?.users ?? s.onCall;
              return (
                <Link
                  key={s.id}
                  to={`/schedules/${s.id}`}
                  className="group flex flex-col gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
                >
                  <div className="flex items-center gap-2">
                    <CalendarDays className="size-4 shrink-0 text-zinc-500" />
                    <span className="truncate text-[13px] font-medium text-zinc-200 group-hover:text-zinc-50">{s.name}</span>
                    {s.team && <Badge tone="accent">{s.team}</Badge>}
                    <span className="ml-auto shrink-0 text-[10px] text-zinc-500">{s.timezone}</span>
                  </div>
                  {users.length ? (
                    <div className="flex flex-col gap-2">
                      {users.map((u) => (
                        <div key={u.id} className="flex items-center gap-2.5">
                          <div className="relative">
                            <Avatar name={u.name} size="md" />
                            <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-emerald-400 ring-2 ring-zinc-900" />
                          </div>
                          <div className="min-w-0">
                            <div className="truncate text-[13px] text-zinc-100">{u.name}</div>
                            <div className="text-[11px] text-zinc-500">
                              {o?.until ? `On call until ${formatWhen(o.until, me.timezone)} ${zoneLabel(me.timezone, o.until)}` : 'On call'}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 text-[13px] text-amber-300/90">
                      <span className="size-2 rounded-full bg-amber-400" /> Nobody on call right now
                    </div>
                  )}
                  {s.shadows.length > 0 && (
                    <div className="flex items-center gap-2 text-[11px] text-zinc-500">
                      <Badge tone="violet">shadowing</Badge>
                      <People people={s.shadows} max={2} />
                    </div>
                  )}
                  {(o?.next || s.gaps7d > 0) && (
                    <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-zinc-800/70 pt-2.5 text-[11px] text-zinc-500">
                      {o?.next && (
                        <span>
                          Next: <span className="text-zinc-300">{o.next.name}</span> <RelativeTime value={o.next.start} />
                        </span>
                      )}
                      {s.gaps7d > 0 && (
                        <Badge tone="rose" className="ml-auto" icon={<TriangleAlert />}>
                          {s.gaps7d === 1 ? '1 gap' : `${s.gaps7d} gaps`} this week
                        </Badge>
                      )}
                    </div>
                  )}
                </Link>
              );
            })}
          </div>

          <h2 className="mb-2.5 text-[13px] font-semibold text-zinc-200">All schedules</h2>
          <Card className="overflow-hidden">
            <Table>
              <THead>
                <TH>Schedule</TH>
                <TH>Rotations</TH>
                <TH priority={2}>Participants</TH>
                <TH>Owners</TH>
                <TH>Next 7 days</TH>
                <TH priority={3}>Time zone</TH>
              </THead>
              <tbody>
                {list.map((s) => {
                  const people = [...new Set(s.layers.flatMap((l) => l.participants))];
                  return (
                    <TR key={s.id} onClick={() => navigate(`/schedules/${s.id}`)}>
                      <TD>
                        <div className="text-[13px] font-medium text-zinc-200">{s.name}</div>
                        {s.description && <div className="max-w-md truncate text-xs text-zinc-500">{s.description}</div>}
                      </TD>
                      <TD>
                        {s.layers.length ? (
                          <div className="flex flex-wrap gap-1">
                            {s.layers.map((l) => (
                              <Badge key={l.id} tone={l.shadow ? 'violet' : 'neutral'} title={rotationSummary(l)}>
                                {l.name} · {l.shadow ? 'shadow' : l.rotationType}
                              </Badge>
                            ))}
                          </div>
                        ) : (
                          <span className="text-xs text-zinc-500">No rotations</span>
                        )}
                      </TD>
                      <TD priority={2} className="text-xs text-zinc-400">{people.length}</TD>
                      <TD className="text-xs text-zinc-400">
                        <People people={s.owners} empty="All admins" max={2} />
                      </TD>
                      <TD>
                        {!s.layers.length ? (
                          <span className="text-xs text-zinc-500">—</span>
                        ) : s.gaps7d > 0 ? (
                          <Badge tone="rose">{s.gaps7d === 1 ? '1 gap' : `${s.gaps7d} gaps`}</Badge>
                        ) : (
                          <Badge tone="emerald">Covered</Badge>
                        )}
                      </TD>
                      <TD priority={3} className="text-xs text-zinc-400">{s.timezone}</TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
          </Card>
        </>
      )}
    </>
  );
}
