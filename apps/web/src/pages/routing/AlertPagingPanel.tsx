import { ArrowRight, CornerDownRight, Layers, Moon, PauseCircle, Split, VolumeX } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { AlertPaging } from '@shared/paging';
import { RelativeTime, SectionCard } from '../../components/data';
import { ProviderIcon } from '../../components/ProviderFields';
import { AlertStatusBadge, SeverityBadge } from '../../components/status';
import { Badge, ButtonLink } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import type { AlertStatus } from '../../lib/types';
import { useAlertPaging } from './api';
import { DeliveryStatus, useServiceNames } from './common';

/**
 * "How was this alert paged?" panel for the alert detail page: routing decision, quiet hours and grouping.
 * Receipts of the notifications the page already lists (`listed`) are shown there instead of here.
 */
export function AlertPagingPanel({ alertId, listed }: { alertId: number; listed: string[] }) {
  const q = useAlertPaging(alertId);
  const svc = useServiceNames();
  const p = q.data;
  return (
    <SectionCard
      title="Routing & paging"
      icon={<Split />}
      actions={
        <ButtonLink to={`/routing/simulate?alertId=${alertId}`} size="xs" variant="ghost">
          Replay
        </ButtonLink>
      }
    >
      {!p ? (
        <p className="text-xs text-zinc-500">{q.error ? 'Could not load paging details.' : 'Loading…'}</p>
      ) : (
        <PanelBody p={{ ...p, deliveries: p.deliveries.filter((r) => !r.notificationId || !listed.includes(r.notificationId)) }} serviceName={svc.name} />
      )}
    </SectionCard>
  );
}

function PanelBody({ p, serviceName }: { p: AlertPaging; serviceName: (id: string | null) => string }) {
  const d = p.decision;
  const s = p.state;
  const now = Date.now();
  const facts: Array<{ icon: ReactNode; text: ReactNode; tone?: string }> = [];
  if (d?.routedFrom) facts.push({ icon: <CornerDownRight />, text: <>Routed here from {serviceName(d.routedFrom)}</> });
  if (s?.suppressed) facts.push({ icon: <VolumeX />, text: 'Recorded without paging (suppressed by a rule); escalating it pages normally', tone: 'text-zinc-300' });
  if (s?.delayedUntil)
    facts.push({
      icon: <PauseCircle />,
      text:
        new Date(s.delayedUntil).getTime() > now ? (
          <>
            Paging paused until {formatDateTime(s.delayedUntil)}; nobody is paged if it resolves first
          </>
        ) : (
          <>Paging was delayed {d?.delayMinutes ? `${d.delayMinutes} min` : ''} to let it settle</>
        ),
    });
  if (s?.quietNotifiedAt)
    facts.push({
      icon: <Moon />,
      text: (
        <>
          Low urgency: notified quietly <RelativeTime value={s.quietNotifiedAt} />
          {s.quietUntil && <>; paging resumes {formatDateTime(s.quietUntil)} if still open</>}
        </>
      ),
    });
  const empty = !d?.rules.length && !facts.length && !p.parent && !p.children.length && !p.deliveries.length && !d?.notes?.length;
  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone={s?.urgency === 'low' ? 'sky' : 'rose'}>{s?.urgency === 'low' ? 'Low urgency' : 'High urgency'}</Badge>
        {d?.rules.map((r) => (
          <Link key={r.id} to="/routing/rules" title={r.scope === 'global' ? 'Global rule' : 'Service rule'}>
            <Badge tone="violet">{r.name}</Badge>
          </Link>
        ))}
      </div>
      {empty && <p className="text-zinc-500">No routing rules matched; it paged through the service’s escalation policy as is.</p>}
      {facts.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {facts.map((f, i) => (
            <li key={i} className={`flex items-start gap-2 ${f.tone ?? 'text-zinc-400'}`}>
              <span className="mt-px shrink-0 text-zinc-500 [&_svg]:size-3.5">{f.icon}</span>
              <span>{f.text}</span>
            </li>
          ))}
        </ul>
      )}
      {d?.notes && d.notes.length > 0 && (
        <ul className="list-disc pl-4 text-zinc-400">
          {d.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      {p.parent && (
        <div className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
          <Layers className="mt-0.5 size-3.5 shrink-0 text-accent-300" />
          <div className="min-w-0">
            <div className="text-zinc-400">Grouped into</div>
            <Link to={`/alerts/${p.parent.id}`} className="flex items-center gap-1.5 text-zinc-100 hover:text-accent-200">
              <span className="text-zinc-500 tabular">#{p.parent.id}</span>
              <span className="truncate">{p.parent.summary}</span>
              <ArrowRight className="size-3 shrink-0" />
            </Link>
            <div className="mt-1">
              <AlertStatusBadge status={p.parent.status as AlertStatus} />
            </div>
          </div>
        </div>
      )}
      {p.children.length > 0 && (
        <div>
          <div className="mb-1 flex items-center gap-1.5 text-zinc-400">
            <Layers className="size-3.5 text-accent-300" /> {p.children.length} related alert{p.children.length === 1 ? '' : 's'} grouped here
          </div>
          <ul className="flex flex-col divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
            {p.children.slice(0, 8).map((c) => (
              <li key={c.id}>
                <Link to={`/alerts/${c.id}`} className="flex items-center gap-2 px-2.5 py-1.5 hover:bg-zinc-800/30">
                  <SeverityBadge severity={c.severity} />
                  <span className="min-w-0 flex-1 truncate text-zinc-200">{c.summary}</span>
                  <span className="shrink-0 text-[11px] text-zinc-500">
                    <RelativeTime value={c.createdAt} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          {p.children.length > 8 && <div className="mt-1 text-[11px] text-zinc-500">and {p.children.length - 8} more</div>}
        </div>
      )}
      {p.deliveries.length > 0 && (
        <div>
          <div className="mb-1 text-zinc-400">Delivery receipts</div>
          <ul className="flex flex-col gap-1.5">
            {p.deliveries.map((r) => (
              <li key={r.id} className="flex items-start gap-2">
                <ProviderIcon type={r.provider} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-zinc-200">
                      {r.userName ? `${r.userName} · ` : ''}
                      {r.to || r.provider}
                    </span>
                    <DeliveryStatus status={r.status} />
                    {r.fallback && (
                      <Badge tone="amber" title="This delivery failed, so the person’s next contact method was tried">
                        fell back
                      </Badge>
                    )}
                  </div>
                  <div className="text-[11px] text-zinc-500">
                    {r.detail ? `${r.detail} · ` : ''}
                    <RelativeTime value={r.updatedAt} />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
