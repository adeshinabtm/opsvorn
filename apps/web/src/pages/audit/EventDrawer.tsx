// Full details of one audit event, with shortcuts to narrow the explorer to its actor or target.
import { Check, Copy, Filter } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { formatDateTime } from '../../lib/format';
import { Drawer } from '../../components/overlay';
import { Avatar, Badge, Button } from '../../components/ui';
import { describeUserAgent } from '../auth/api';
import type { AuditEvent } from './api';
import { ChangeList, changesOf, MetaSummary } from './details';
import { actionLabel, actionTone, entityLabel, entityLink, entityName, systemActor, viaLabel } from './labels';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[120px_minmax(0,1fr)] gap-3 py-2 text-[13px]">
      <dt className="text-zinc-500">{label}</dt>
      <dd className="min-w-0 text-zinc-200">{children}</dd>
    </div>
  );
}

function CopyJson({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="xs"
      variant="ghost"
      icon={copied ? <Check /> : <Copy />}
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? 'Copied' : 'Copy JSON'}
    </Button>
  );
}

export function EventDrawer({
  event,
  onClose,
  onFilterActor,
  onFilterEntity,
}: {
  event: AuditEvent | null;
  onClose: () => void;
  onFilterActor: (actor: string) => void;
  onFilterEntity: (entityType: string, entityId: string) => void;
}) {
  if (!event) return null;
  const e = event;
  const link = entityLink(e);
  const name = entityName(e);
  const changes = changesOf(e.meta);
  const { changes: _c, ...rest } = e.meta ?? {};
  const json = JSON.stringify(
    { id: e.id, time: e.createdAt, actor: e.userId ? { id: e.userId, name: e.userName, email: e.userEmail } : null, action: e.action, entityType: e.entityType, entityId: e.entityId, via: e.via, ip: e.ip, userAgent: e.userAgent, meta: e.meta },
    null,
    2,
  );
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          <Badge tone={actionTone(e.action)}>{actionLabel(e.action)}</Badge>
          <span className="truncate">
            {entityLabel(e.entityType)}
            {name && <span className="text-zinc-400"> · {name}</span>}
          </span>
        </span>
      }
      description={`Event #${e.id} · ${formatDateTime(e.createdAt, { year: 'numeric', second: '2-digit', timeZoneName: 'short' })}`}
    >
      <div className="flex flex-col gap-6">
        <dl className="divide-y divide-zinc-800/70">
          <Row label="Actor">
            {e.userId ? (
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <Avatar name={e.userName ?? '?'} size="sm" />
                  <div className="min-w-0">
                    <div className="truncate">{e.userName ?? 'Deleted member'}</div>
                    {e.userEmail && <div className="truncate text-[11px] text-zinc-500">{e.userEmail}</div>}
                  </div>
                </div>
                <Button size="xs" variant="ghost" icon={<Filter />} onClick={() => onFilterActor(e.userId!)}>
                  Only this actor
                </Button>
              </div>
            ) : (
              <span className="text-zinc-400">{systemActor(e)}</span>
            )}
          </Row>
          <Row label="Target">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <span className="text-zinc-400">{entityLabel(e.entityType)}</span>
                {link ? (
                  <Link to={link} className="ml-1.5 text-accent-300 hover:underline" onClick={onClose}>
                    {name ?? 'Open'}
                  </Link>
                ) : (
                  name && <span className="ml-1.5">{name}</span>
                )}
                {e.entityId && <div className="truncate font-mono text-[11px] text-zinc-500">{e.entityId}</div>}
              </div>
              {e.entityId && (
                <Button size="xs" variant="ghost" icon={<Filter />} onClick={() => onFilterEntity(e.entityType, e.entityId!)}>
                  History
                </Button>
              )}
            </div>
          </Row>
          <Row label="Through">{viaLabel(e.via)}</Row>
          {(e.ip || e.userAgent) && (
            <Row label="From">
              {e.ip && <span className="font-mono text-xs">{e.ip}</span>}
              {e.userAgent && (
                <div className="text-xs text-zinc-400" title={e.userAgent}>
                  {describeUserAgent(e.userAgent)}
                </div>
              )}
            </Row>
          )}
          {Object.keys(rest).length > 0 && (
            <Row label="Details">
              <MetaSummary action={e.action} meta={rest} />
            </Row>
          )}
        </dl>

        {changes && (
          <section className="flex flex-col gap-2">
            <h3 className="text-xs font-medium text-zinc-300">Changes</h3>
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 p-3">
              <ChangeList changes={changes} />
            </div>
          </section>
        )}

        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-zinc-300">Raw event</h3>
            <CopyJson value={json} />
          </div>
          <pre className="max-h-96 overflow-auto rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-3 font-mono text-[11px] leading-relaxed text-zinc-300">{json}</pre>
        </section>
      </div>
    </Drawer>
  );
}
