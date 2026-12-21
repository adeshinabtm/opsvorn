import { clsx } from 'clsx';
import { CalendarClock, Plug, User } from 'lucide-react';
import type { EscalationTargetType } from '../../lib/types';

export const TARGET_META: Record<EscalationTargetType, { label: string; icon: typeof User; tone: string; to: (id: string) => string | null }> = {
  user: { label: 'Person', icon: User, tone: 'border-violet-500/30 bg-violet-500/10 text-violet-200', to: () => '/users' },
  schedule: { label: 'Schedule', icon: CalendarClock, tone: 'border-sky-500/30 bg-sky-500/10 text-sky-200', to: (id) => `/schedules/${id}` },
  channel: { label: 'Channel', icon: Plug, tone: 'border-amber-500/30 bg-amber-500/10 text-amber-200', to: () => '/channels' },
};

export function TargetChip({ type, name, onRemove, className }: { type: EscalationTargetType; name: string | null; onRemove?: () => void; className?: string }) {
  const meta = TARGET_META[type];
  const Icon = meta.icon;
  return (
    <span className={clsx('inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs', meta.tone, className)} title={`${meta.label}: ${name ?? 'deleted'}`}>
      <Icon className="size-3 shrink-0 opacity-80" />
      <span className="truncate">{name ?? <em className="opacity-70">deleted</em>}</span>
      {onRemove && (
        <button type="button" onClick={onRemove} className="-mr-0.5 ml-0.5 rounded opacity-60 hover:opacity-100" aria-label={`Remove ${name ?? 'target'}`}>
          ×
        </button>
      )}
    </span>
  );
}
