import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { Ban, CheckCircle2, ChevronDown, Eye, FileText, RotateCcw, Siren, Waypoints, XCircle } from 'lucide-react';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Textarea } from '../../components/form';
import { Menu } from '../../components/overlay';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { appsecApi, useSignal, type AttackEvent, type SignalDetail, type SignalStatus } from './api';
import { BlockModal } from './attacks-ui';
import { SignalTimeline } from './charts';
import { AppsecNav, Method, RuleBadge, SeverityBadge, SIGNAL_STATUS_LABEL, SignalStatusBadge } from './util';

export default function Signal() {
  const { id = '' } = useParams();
  const q = useSignal(id);
  useDocumentTitle(q.data?.signal.title ?? 'Signal');
  return (
    <div>
      <QueryState query={q}>{(data) => <SignalView data={data} />}</QueryState>
    </div>
  );
}

function SignalView({ data }: { data: SignalDetail }) {
  const { signal: s, ip } = data;
  const canWrite = useCan('responder');
  const [blocking, setBlocking] = useState(false);
  const [note, setNote] = useState(s.statusNote ?? '');
  const update = useAction((patch: { status?: SignalStatus; note?: string | null }) => appsecApi.updateSignal(s.id, patch), {
    invalidate: ['appsec'],
    success: (r) => `Signal ${SIGNAL_STATUS_LABEL[r.status].toLowerCase()}`,
  });
  const block = useAction((b: { minutes: number | null; reason: string }) => appsecApi.blockSignal(s.id, { minutes: b.minutes, reason: b.reason || undefined }), {
    invalidate: ['appsec'],
    success: (r) => (r.created ? `${s.ip} blocked` : `${s.ip} was already blocked; expiry updated`),
    onSuccess: () => setBlocking(false),
  });
  const active = s.status === 'open' || s.status === 'in_progress';

  return (
    <>
      <PageHeader
        back={{ to: '/app-security/attacks', label: 'Attacks' }}
        icon={<Siren />}
        title={s.title}
        meta={
          <div className="flex flex-wrap items-center gap-2">
            <SeverityBadge severity={s.severity} />
            <SignalStatusBadge status={s.status} />
            <RuleBadge rule={s.rule} />
            {s.blocked && (
              <Badge tone="rose" icon={<Ban />}>
                IP blocked
              </Badge>
            )}
            {s.alertId && (
              <Link to={`/alerts/${s.alertId}`}>
                <Badge tone="violet" icon={<Siren />}>
                  Paged · alert #{s.alertId}
                </Badge>
              </Link>
            )}
          </div>
        }
        actions={
          canWrite && (
            <>
              {!s.blocked && !ip.private && (
                <Button variant="danger" icon={<Ban />} onClick={() => setBlocking(true)}>
                  Block {s.ip}
                </Button>
              )}
              <Menu
                width="w-56"
                trigger={({ toggle }) => (
                  <Button icon={<ChevronDown />} onClick={toggle} loading={update.isPending}>
                    {active ? 'Triage' : 'Reopen'}
                  </Button>
                )}
                items={
                  active
                    ? [
                        { label: 'Investigating', icon: <Eye />, disabled: s.status === 'in_progress', onClick: () => update.mutate({ status: 'in_progress', note: note.trim() || null }) },
                        { label: 'Resolve', icon: <CheckCircle2 />, onClick: () => update.mutate({ status: 'resolved', note: note.trim() || null }) },
                        { label: 'False positive', icon: <XCircle />, onClick: () => update.mutate({ status: 'false_positive', note: note.trim() || null }) },
                      ]
                    : [{ label: 'Reopen', icon: <RotateCcw />, onClick: () => update.mutate({ status: 'open' }) }]
                }
              />
            </>
          )
        }
      />
      <AppsecNav />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-4">
          <SectionCard title="Activity" description={activityLine(s)}>
            <SignalTimeline timeline={data.timeline} height={150} />
          </SectionCard>
          <SectionCard title="Attack attempts" description={data.events.length < s.events ? `Latest ${data.events.length} of ${formatNumber(s.events)}` : undefined} bodyClassName="p-0">
            {data.events.length === 0 ? <EmptyState compact icon={<Siren />} title="No events retained" /> : <EventsTable events={data.events} />}
          </SectionCard>
        </div>
        <div className="space-y-4">
          <SectionCard title="Details">
            <DescriptionList
              items={[
                ['Rule', s.ruleName],
                ['Attempts', formatNumber(s.events)],
                ['First seen', <RelativeTime value={s.firstSeen} />],
                ['Last seen', <RelativeTime value={s.lastSeen} />],
                ['Services', s.services.join(', ')],
                s.endpoints.length ? ['Endpoints', <EndpointList items={s.endpoints} />] : null,
                s.users.length ? ['Targeted users', <span className="font-mono text-xs break-all">{s.users.slice(0, 10).join(', ')}{s.users.length > 10 ? ` +${s.users.length - 10}` : ''}</span>] : null,
                s.userAgents.length ? ['User agents', <span className="font-mono text-[11px] break-all text-zinc-400">{s.userAgents.slice(0, 3).join(' · ')}</span>] : null,
              ]}
            />
          </SectionCard>
          <SectionCard title={`Source ${ip.ip}`}>
            <DescriptionList
              items={[
                ['Network', ip.private ? 'Private / internal address' : 'Public'],
                ['Signals', formatNumber(ip.signals)],
                ['Attempts', formatNumber(ip.events)],
                ['Active since', ip.firstSeen ? <RelativeTime value={ip.firstSeen} /> : '—'],
                ['Rules', ip.rules.length ? <span className="flex flex-col gap-1">{ip.rules.map((r) => <RuleBadge key={r.rule} rule={r.rule} />)}</span> : '—'],
                ['Denylist', ip.blocked ? <span className="text-rose-300">Blocked {ip.blocked.expiresAt ? `until ${formatDateTime(ip.blocked.expiresAt)}` : 'permanently'}</span> : 'Not blocked'],
              ]}
            />
            <div className="mt-3 flex flex-wrap gap-2">
              <ButtonLink size="xs" variant="ghost" to={`/app-security/attacks?ip=${encodeURIComponent(ip.ip)}&status=all`}>
                All signals from this IP
              </ButtonLink>
              {ip.blocked && (
                <ButtonLink size="xs" variant="ghost" to="/app-security/denylist">
                  Denylist
                </ButtonLink>
              )}
            </div>
            {ip.private && <p className="mt-3 text-xs text-zinc-500">Private addresses usually belong to a proxy or load balancer. Configure it to forward X-Forwarded-For, or allowlist it in settings.</p>}
          </SectionCard>
          <SectionCard title="Notes">
            {s.statusBy && (
              <p className="mb-2 text-xs text-zinc-500">
                {SIGNAL_STATUS_LABEL[s.status]} by {s.statusBy.name} <RelativeTime value={s.statusAt} />
              </p>
            )}
            {canWrite ? (
              <>
                <Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What did you find? Who is handling it?" maxLength={2000} />
                <div className="mt-2 flex justify-end">
                  <Button size="sm" disabled={note === (s.statusNote ?? '')} loading={update.isPending} onClick={() => update.mutate({ note: note.trim() || null })}>
                    Save note
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-[13px] whitespace-pre-wrap text-zinc-300">{s.statusNote || 'No notes.'}</p>
            )}
          </SectionCard>
        </div>
      </div>
      <BlockModal
        open={blocking}
        target={s.ip}
        defaultReason={`${s.ruleName}: ${s.title}`.slice(0, 500)}
        pending={block.isPending}
        context="Blocks the address at your edge through the denylist feed and links the entry to this signal."
        onClose={() => setBlocking(false)}
        onSubmit={(b) => block.mutate(b)}
      />
    </>
  );
}

function activityLine(s: SignalDetail['signal']): string {
  const first = formatDateTime(s.firstSeen);
  const last = formatDateTime(s.lastSeen);
  const attempts = s.events === 1 ? '1 attempt' : pluralize(s.events, 'attempt');
  return first === last ? `${attempts} from ${s.ip} at ${first}` : `${attempts} from ${s.ip} between ${first} and ${last}`;
}

function EndpointList({ items }: { items: string[] }) {
  return (
    <ul className="space-y-0.5">
      {items.slice(0, 6).map((e) => {
        const [method, ...rest] = e.split(' ');
        return (
          <li key={e} className="flex min-w-0 items-center gap-1 text-xs">
            {rest.length ? <Method method={method!} /> : null}
            <span className="truncate font-mono text-zinc-300">{rest.length ? rest.join(' ') : e}</span>
          </li>
        );
      })}
      {items.length > 6 && <li className="text-[11px] text-zinc-500">+{items.length - 6} more</li>}
    </ul>
  );
}

function EventsTable({ events }: { events: AttackEvent[] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <Table>
      <THead>
        <TH>Time</TH>
        <TH>Request</TH>
        <TH>Matched</TH>
        <TH className="text-right">Status</TH>
        <TH className="w-20" />
      </THead>
      <tbody>
        {events.map((e) => (
          <EventRow key={e.id} e={e} open={open === e.id} onToggle={() => setOpen(open === e.id ? null : e.id)} />
        ))}
      </tbody>
    </Table>
  );
}

function EventRow({ e, open, onToggle }: { e: AttackEvent; open: boolean; onToggle: () => void }) {
  const ts = new Date(e.ts).getTime();
  return (
    <>
      <TR onClick={onToggle} selected={open}>
        <TD className="text-xs whitespace-nowrap text-zinc-400">{formatDateTime(e.ts, { second: '2-digit' })}</TD>
        <TD className="max-w-[26rem]">
          <div className="flex min-w-0 items-center gap-1">
            {e.method && <Method method={e.method} />}
            <span className="truncate font-mono text-xs text-zinc-200" title={e.path ?? e.route ?? ''}>
              {e.path ?? e.route ?? '—'}
            </span>
          </div>
          <div className="text-[11px] text-zinc-500">{e.service}</div>
        </TD>
        <TD className="max-w-[18rem]">
          <div className="flex items-center gap-2">
            <RuleBadge rule={e.rule} />
            {e.location && <Badge tone="neutral">{e.location}</Badge>}
          </div>
          {e.payload && (
            <div className="truncate font-mono text-[11px] text-rose-200/80" title={e.payload}>
              {e.payload}
            </div>
          )}
        </TD>
        <TD className="tabular text-right font-mono text-xs text-zinc-400">{e.httpStatus ?? '—'}</TD>
        <TD onClick={(ev) => ev.stopPropagation()} className="text-right">
          {e.traceId ? (
            <ButtonLink size="xs" variant="ghost" icon={<Waypoints />} to={`/apm/traces/${e.traceId}${e.spanId ? `?span=${e.spanId}` : ''}`}>
              Trace
            </ButtonLink>
          ) : e.logId ? (
            <ButtonLink size="xs" variant="ghost" icon={<FileText />} to={`/logs?log=${e.logId}&from=${ts - 300_000}&to=${ts + 300_000}`}>
              Log
            </ButtonLink>
          ) : null}
        </TD>
      </TR>
      {open && (
        <tr className="bg-zinc-950/40">
          <td colSpan={5} className="px-4 py-3">
            <DescriptionList
              className="text-xs"
              items={[
                ['Route', e.route ? <span className="font-mono">{e.route}</span> : '—'],
                ['Payload', e.payload ? <span className="font-mono break-all text-rose-200">{e.payload}</span> : '—'],
                ['User agent', e.userAgent ? <span className="font-mono break-all">{e.userAgent}</span> : '—'],
                e.userId ? ['User', <span className="font-mono">{e.userId}</span>] : null,
                e.env ? ['Environment', e.env] : null,
                ['Severity', <SeverityBadge severity={e.severity} />],
              ]}
            />
          </td>
        </tr>
      )}
    </>
  );
}
