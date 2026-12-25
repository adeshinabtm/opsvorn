// Readable view of an alert's structured details. Links open and values are formatted; ids and other
// machine values stay available under "All fields".
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { keyWords } from '@shared/alertsource';
import { DescriptionList } from '../../components/data';
import { MONITOR_TYPE_META } from '../../components/status';
import { Badge } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import type { MonitorType } from '../../lib/types';

const FIELD_LABELS: Record<string, string> = {
  env: 'Environment',
  exploreUrl: 'Data',
  groupKey: 'Group',
  inboundSource: 'Integration',
  ip: 'IP address',
  issueUrl: 'Issue',
  monitorType: 'Monitor type',
  notAfter: 'Expires',
  runbookUrl: 'Runbook',
  url: 'Link',
};

const isPlain = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const isLink = (v: unknown): v is string => typeof v === 'string' && /^(https?:\/\/|\/(?!\/))\S+$/.test(v);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** Fields holding a machine value such as `new_issue`. */
const WORDED = new Set(['action', 'kind', 'reason', 'rule', 'status', 'trigger', 'type', 'urgency']);

const LINK = 'break-all text-accent-300 hover:text-accent-200';

function FieldLink({ field, href }: { field: string; href: string }) {
  const own = href.startsWith('/') ? href : href.startsWith(`${window.location.origin}/`) ? href.slice(window.location.origin.length) : null;
  if (own) return <Link className={LINK} to={own}>{field === 'exploreUrl' ? 'Explore the data behind this alert' : 'Open in Opsvorn'}</Link>;
  return (
    <a className={LINK} href={href} target="_blank" rel="noreferrer">
      {href}
    </a>
  );
}

function fieldValue(key: string, v: unknown): ReactNode {
  if (isLink(v)) return <FieldLink field={key} href={v} />;
  if (key === 'monitorType') return MONITOR_TYPE_META[v as MonitorType]?.label ?? keyWords(String(v));
  if (typeof v === 'number') return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (typeof v === 'string' && WORDED.has(key) && /^[a-z]+([_-][a-z]+)*$/.test(v)) return keyWords(v);
  if (typeof v === 'string') return ISO_DATE.test(v) ? formatDateTime(v, { year: 'numeric' }) : v;
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  const tags = Array.isArray(v) ? v.map(String) : Object.entries(v as object).map(([k, x]) => `${k}:${x}`);
  return (
    <span className="flex flex-wrap gap-1">
      {tags.map((t) => (
        <Badge key={t} tone="neutral">
          {t}
        </Badge>
      ))}
    </span>
  );
}

/** Fields worth reading: no ids, nothing the page already shows, nothing nested. */
function readable(meta: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(meta).filter(([k, v]) => {
    if (k === 'level' || /(Id|Uuid)$/.test(k) || (typeof v === 'string' && UUID.test(v))) return false;
    if (k === 'groupKey') return v !== '*';
    if (k === 'group' && typeof v === 'object') return !meta.groupKey;
    if (k === 'value' && meta.monitorType === 'composite') return false;
    return isPlain(v) || Object.values(v as object).every(isPlain);
  });
}

export function AlertFields({ meta }: { meta: Record<string, unknown> | null | undefined }) {
  // `paging` (the routing decision) is shown in the Routing & paging panel.
  const all = Object.entries(meta ?? {}).filter(([k, v]) => k !== 'paging' && v !== null && v !== undefined && v !== '');
  if (!all.length) return null;
  const shown = readable(Object.fromEntries(all));
  return (
    <div className="mt-4 border-t border-zinc-800/70 pt-4 text-xs">
      {shown.length > 0 && <DescriptionList className="mb-3 text-xs" items={shown.map(([k, v]) => [FIELD_LABELS[k] ?? keyWords(k), fieldValue(k, v)])} />}
      <details>
        <summary className="cursor-pointer text-zinc-500 hover:text-zinc-300">All fields</summary>
        <DescriptionList
          className="mt-3 text-xs"
          items={all.map(([k, v]) => [
            <span className="font-mono">{k}</span>,
            <span className="font-mono break-all text-zinc-300">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>,
          ])}
        />
      </details>
    </div>
  );
}
