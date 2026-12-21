import { Ban, Clock, Code2, EyeOff, Globe, KeyRound, Link2, Mail, type LucideIcon } from 'lucide-react';
import { ALL_VALUES } from '@shared/dashboards';
import type { DeliveryStatus, ShareKind, ShareLink, ShareMode, ShareStatus, VersionKind } from '@shared/dashshare';
import { relativeRangeLabel } from '../../components/timerange';
import { Badge, type BadgeTone } from '../../components/ui';
import { formatDateTime, relativeTime } from '../../lib/format';

export const MODE_META: Record<ShareMode, { label: string; short: string; icon: LucideIcon; tone: BadgeTone }> = {
  public: { label: 'Anyone with the link', short: 'Public', icon: Globe, tone: 'sky' },
  password: { label: 'Password protected', short: 'Password', icon: KeyRound, tone: 'amber' },
  invite: { label: 'Invited people only', short: 'Invite-only', icon: Mail, tone: 'violet' },
};

export const KIND_META: Record<ShareKind, { label: string; icon: LucideIcon }> = {
  link: { label: 'Link', icon: Link2 },
  embed: { label: 'Embed', icon: Code2 },
};

const STATUS_META: Record<ShareStatus, { label: string; tone: BadgeTone; icon?: LucideIcon }> = {
  active: { label: 'Active', tone: 'emerald' },
  expired: { label: 'Expired', tone: 'slate', icon: Clock },
  revoked: { label: 'Revoked', tone: 'rose', icon: Ban },
  disabled: { label: 'Disabled by policy', tone: 'orange', icon: EyeOff },
};

export function LinkStatusBadge({ status }: { status: ShareStatus }) {
  const m = STATUS_META[status];
  const Icon = m.icon;
  return (
    <Badge tone={m.tone} icon={Icon ? <Icon /> : undefined} title={status === 'disabled' ? 'An admin turned off this kind of link in the sharing policy' : undefined}>
      {m.label}
    </Badge>
  );
}

export function ModeBadge({ mode }: { mode: ShareMode }) {
  const m = MODE_META[mode];
  const Icon = m.icon;
  return (
    <Badge tone={m.tone} icon={<Icon />} title={m.label}>
      {m.short}
    </Badge>
  );
}

export function KindBadge({ kind }: { kind: ShareKind }) {
  const m = KIND_META[kind];
  const Icon = m.icon;
  return <Badge icon={<Icon />}>{m.label}</Badge>;
}

const DELIVERY_META: Record<DeliveryStatus, { label: string; tone: BadgeTone }> = {
  ok: { label: 'Delivered', tone: 'emerald' },
  partial: { label: 'Partly delivered', tone: 'amber' },
  failed: { label: 'Failed', tone: 'rose' },
};

export function DeliveryBadge({ status, title }: { status: DeliveryStatus; title?: string }) {
  const m = DELIVERY_META[status];
  return (
    <Badge tone={m.tone} title={title}>
      {m.label}
    </Badge>
  );
}

export const VERSION_KIND_META: Record<VersionKind, { label: string; tone: BadgeTone }> = {
  created: { label: 'Created', tone: 'emerald' },
  baseline: { label: 'Baseline', tone: 'slate' },
  edit: { label: 'Edit', tone: 'neutral' },
  restore: { label: 'Restore', tone: 'violet' },
  external: { label: 'API / import', tone: 'sky' },
};

/** "Past 4 hours" for a relative range key. */
export const rangeLabel = (key: string) => relativeRangeLabel(key);

/** A variable value as people read it. */
export const valueLabel = (v: string) => (v === ALL_VALUES ? 'All' : v);

/** "Never", "in 6 days", "Expired 2 days ago". */
export function expiryText(link: Pick<ShareLink, 'expiresAt' | 'status'>, now = Date.now()): string {
  if (!link.expiresAt) return 'Never';
  const t = new Date(link.expiresAt).getTime();
  return t <= now ? `Expired ${relativeTime(t, now)}` : relativeTime(t, now);
}

export function ExpiryText({ link }: { link: Pick<ShareLink, 'expiresAt' | 'status'> }) {
  return (
    <span title={link.expiresAt ? formatDateTime(link.expiresAt, { year: 'numeric' }) : 'This link does not expire'} className={link.expiresAt ? '' : 'text-zinc-500'}>
      {expiryText(link)}
    </span>
  );
}

/** One-line description of who can open a link. */
export function audienceText(link: Pick<ShareLink, 'mode' | 'invitees'>): string {
  if (link.mode === 'public') return 'Anyone with the link';
  if (link.mode === 'password') return 'Anyone with the link and password';
  const n = link.invitees.length;
  if (n === 1) return link.invitees[0]!;
  return `${link.invitees.slice(0, 2).join(', ')}${n > 2 ? ` +${n - 2}` : ''}`;
}
