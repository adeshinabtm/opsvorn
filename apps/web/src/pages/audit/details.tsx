// Readable rendering of audit metadata: field changes, sign-in details and everything else.
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowRight } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { formatDate, pluralize, titleCase } from '../../lib/format';
import { usersApi } from '../users/api';
import { entityLabel } from './labels';

const LOGIN_REASONS: Record<string, string> = {
  wrong_password: 'Wrong password',
  no_password: 'No password set',
  sso_required: 'Single sign-on required',
  wrong_mfa_code: 'Wrong two-factor code',
  wrong_recovery_code: 'Wrong recovery code',
  unknown_user: 'Unknown email',
  unknown_email: 'Unknown email',
  service_account: 'Service account',
  deactivated: 'Account deactivated',
  rate_limited: 'Too many attempts',
};

const FIELD_LABELS: Record<string, string> = {
  customRoleId: 'custom role',
  defaultRole: 'default role',
  deprovision: 'removal',
  enforceSso: 'require SSO',
  requireMfa: 'require 2FA',
  breakGlassUserIds: 'break-glass owners',
  sessionIdleMinutes: 'idle timeout',
  sessionMaxHours: 'max session',
  allowedEmailDomains: 'allowed domains',
  retentionDays: 'retention',
  jitProvisioning: 'just-in-time accounts',
  groupMappings: 'group mappings',
  syncRoles: 'sync roles',
  hasSecret: 'secret',
  ipAllowlist: 'IP allowlist',
  expiresAt: 'expiry',
};

/** Keys shown elsewhere (the target name) or only useful as raw data. */
const HIDDEN = new Set(['name', 'title', 'slug', 'email', 'scheduleId', 'serviceId', 'userId', 'entityId', 'scimToken', 'changes', 'filter']);

/** How a member was created (`meta.source`). */
const SOURCES: Record<string, string> = { sso: 'First sign-in', scim: 'SCIM', invite: 'Invite' };

/** How a password sign-in passed two-factor authentication (`meta.mfa`). */
const MFA_METHODS: Record<string, string> = { totp: 'with 2FA', recovery: 'with a recovery code', enrolled: 'set up 2FA' };

export const fieldLabel = (k: string) => FIELD_LABELS[k] ?? k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();

export const loginReason = (r: string) => LOGIN_REASONS[r] ?? r;

/** Short display of any recorded value. */
export function formatValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'none';
  if (v === true) return 'on';
  if (v === false) return 'off';
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'object' && x !== null ? JSON.stringify(x) : String(x))).join(', ') : 'none';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Fields holding IDs that read better as names. */
const ID_FIELDS: Record<string, 'user' | 'role'> = { breakGlassUserIds: 'user', customRoleId: 'role' };

type Names = { user: (id: string) => string | undefined; role: (id: string) => string | undefined };

/** Loads member and role names only when one of `keys` needs them; falls back to raw IDs without access. */
function useNames(keys: string[]): Names {
  const needUsers = keys.some((k) => ID_FIELDS[k] === 'user');
  const needRoles = keys.some((k) => ID_FIELDS[k] === 'role');
  const users = useQuery({ queryKey: ['users', 'directory'], queryFn: usersApi.directory, enabled: needUsers, staleTime: 60_000 });
  const roles = useQuery({ queryKey: ['roles'], queryFn: usersApi.roles, enabled: needRoles, staleTime: 60_000 });
  return useMemo<Names>(() => {
    const u = new Map(users.data?.map((m) => [m.id, m.name] as const));
    const r = new Map(roles.data?.map((x) => [x.id, x.name] as const));
    return { user: (id) => u.get(id), role: (id) => r.get(id) };
  }, [users.data, roles.data]);
}

const hoursText = (n: number) => (n >= 24 && n % 24 === 0 ? pluralize(n / 24, 'day') : pluralize(n, 'hour'));
const minutesText = (n: number) => (n >= 60 && n % 60 === 0 ? hoursText(n / 60) : `${n} min`);
const daysText = (n: number) => (n >= 365 && n % 365 === 0 ? pluralize(n / 365, 'year') : pluralize(n, 'day'));

/** Display of a value recorded for field `k`: durations with units, role names, dates and resolved IDs. */
export function formatField(k: string, v: unknown, names?: Names): string {
  if (typeof v === 'number') {
    if (k === 'sessionMaxHours') return hoursText(v);
    if (k === 'sessionIdleMinutes') return minutesText(v);
    if (k === 'retentionDays') return daysText(v);
  }
  if (k === 'sessionIdleMinutes' && v === null) return 'never';
  if ((k === 'role' || k === 'defaultRole') && typeof v === 'string') return titleCase(v);
  if (k === 'expiresAt' && typeof v === 'string') return formatDate(v);
  const kind = ID_FIELDS[k];
  if (kind && names) {
    const one = (id: unknown) => (typeof id === 'string' ? (names[kind](id) ?? id) : formatValue(id));
    if (Array.isArray(v)) return v.length ? v.map(one).join(', ') : 'none';
    if (typeof v === 'string') return one(v);
  }
  return formatValue(v);
}

export type Changes = Record<string, unknown>;

export function changesOf(meta: Record<string, unknown> | null): Changes | null {
  const c = meta?.changes;
  return c && typeof c === 'object' && !Array.isArray(c) && Object.keys(c).length ? (c as Changes) : null;
}

const isPair = (v: unknown): v is [unknown, unknown] => Array.isArray(v) && v.length === 2;

function Value({ text, strike }: { text: string; strike?: boolean }) {
  return (
    <span className={clsx('max-w-56 truncate font-mono text-[11px]', text === 'none' ? 'text-zinc-500 italic' : strike ? 'text-zinc-500 line-through decoration-zinc-600' : 'text-zinc-200')} title={text}>
      {text}
    </span>
  );
}

/** One line per changed field: "field  before → after". */
export function ChangeList({ changes, limit }: { changes: Changes; limit?: number }) {
  const entries = Object.entries(changes);
  const shown = limit ? entries.slice(0, limit) : entries;
  const names = useNames(shown.map(([k]) => k));
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {shown.map(([k, v]) => (
        <div key={k} className="flex min-w-0 items-center gap-1.5 text-xs">
          <span className="shrink-0 text-zinc-500">{fieldLabel(k)}</span>
          {isPair(v) ? (
            <>
              <Value text={formatField(k, v[0], names)} strike />
              <ArrowRight className="size-3 shrink-0 text-zinc-600" />
              <Value text={formatField(k, v[1], names)} />
            </>
          ) : (
            <Value text={formatField(k, v, names)} />
          )}
        </div>
      ))}
      {limit && entries.length > limit && <span className="text-[11px] text-zinc-500">+{pluralize(entries.length - limit, 'more change')}</span>}
    </div>
  );
}

/** Details shown in a table row; opening the event shows all of them. */
const MAX_CHIPS = 4;

/** A compact, human summary of an event's metadata for the table. */
export function MetaSummary({ action, meta }: { action: string; meta: Record<string, unknown> | null }) {
  const names = useNames(meta ? Object.keys(meta) : []);
  if (!meta) return <span className="text-zinc-600">—</span>;
  const changes = changesOf(meta);
  const parts: ReactNode[] = [];
  const chip = (key: string, node: ReactNode, tone?: 'rose' | 'emerald') =>
    parts.push(
      <span
        key={key}
        className={clsx(
          'inline-flex max-w-full items-center gap-1 rounded px-1.5 py-px text-[11px] whitespace-nowrap',
          tone === 'rose' ? 'bg-rose-500/10 text-rose-300' : tone === 'emerald' ? 'bg-emerald-500/10 text-emerald-300' : 'bg-zinc-800/70 text-zinc-300',
        )}
      >
        {node}
      </span>,
    );

  for (const [k, v] of Object.entries(meta)) {
    if (HIDDEN.has(k) || v === null || v === undefined) continue;
    if (k === 'method' && typeof v === 'string') chip(k, v === 'sso' ? 'Single sign-on' : v === 'password' ? 'Password' : titleCase(v));
    else if (k === 'mfa') {
      if (v === true) chip(k, 'with 2FA', 'emerald');
      else if (typeof v === 'string') chip(k, MFA_METHODS[v] ?? `2FA: ${v}`, 'emerald');
    } else if (k === 'reason' && typeof v === 'string') chip(k, loginReason(v), action === 'login_failed' ? 'rose' : undefined);
    else if (k === 'provider' && typeof v === 'string') chip(k, <>via {v}</>);
    else if (k === 'role' && typeof v === 'string') chip(k, <><span className="text-zinc-500">role</span> {titleCase(v)}</>);
    else if (k === 'source' && typeof v === 'string') chip(k, SOURCES[v] ?? titleCase(v));
    else if (k === 'customRoleId') chip(k, typeof v === 'string' && names.role(v) ? <><span className="text-zinc-500">custom role</span> {names.role(v)}</> : 'Custom role');
    else if (k === 'active' && typeof v === 'boolean') {
      if (!v) chip(k, 'Inactive', 'rose');
    }
    else if (k === 'type' && typeof v === 'string' && action.endsWith('assign_resource')) chip(k, entityLabel(v));
    else if ((k === 'member' || k === 'resource') && typeof v === 'string') chip(k, v);
    else if (k === 'fields' && Array.isArray(v)) parts.push(<span key={k} className="text-xs text-zinc-400">Changed <span className="text-zinc-200">{v.map((f) => fieldLabel(String(f))).join(', ') || 'nothing'}</span></span>);
    else if (k === 'ids' && Array.isArray(v)) parts.push(<span key={k} className="text-xs text-zinc-400" title={v.join(', ')}>{pluralize(v.length, 'item')}</span>);
    else if (k === 'sections' && Array.isArray(v)) parts.push(<span key={k} className="text-xs text-zinc-400">Sections <span className="text-zinc-200">{v.join(', ')}</span></span>);
    else if (k === 'rows' && typeof v === 'number') chip(k, pluralize(v, 'row'));
    else if (k === 'format' && typeof v === 'string') chip(k, v.toUpperCase());
    else if (k === 'permissions' && Array.isArray(v)) chip(k, pluralize(v.length, 'permission'));
    else if (k === 'scopes' && Array.isArray(v)) chip(k, `${pluralize(v.length, 'scope')}`);
    else
      chip(
        k,
        <>
          <span className="text-zinc-500">{fieldLabel(k)}</span>
          <span className="truncate font-mono">{formatField(k, v, names)}</span>
        </>,
      );
  }

  if (!changes && !parts.length) return <span className="text-zinc-600">—</span>;
  const shown = parts.length > MAX_CHIPS + 1 ? parts.slice(0, MAX_CHIPS) : parts;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {changes && <ChangeList changes={changes} limit={2} />}
      {shown.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          {shown}
          {shown.length < parts.length && <span className="text-[11px] whitespace-nowrap text-zinc-500">+{parts.length - shown.length} more</span>}
        </div>
      )}
    </div>
  );
}
