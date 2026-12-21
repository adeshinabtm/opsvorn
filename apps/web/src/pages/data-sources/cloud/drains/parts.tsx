import type { Drain } from '@shared/drains';
import { clsx } from 'clsx';
import { CircleCheck, Info, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { CodeBlock, CopyField } from '../../../../components/data';
import { Badge, type BadgeTone } from '../../../../components/ui';
import { relativeTime } from '../../../../lib/format';
import { StepNumber } from '../../parts';

export type DrainHealth = 'active' | 'pending' | 'error' | 'paused';

export function drainHealth(d: Drain): DrainHealth {
  return d.enabled ? d.status : 'paused';
}

const HEALTH: Record<DrainHealth, { tone: BadgeTone; label: string; dot: string }> = {
  active: { tone: 'emerald', label: 'Receiving', dot: 'bg-emerald-400' },
  pending: { tone: 'sky', label: 'Waiting', dot: 'bg-sky-400' },
  error: { tone: 'rose', label: 'Failing', dot: 'bg-rose-400' },
  paused: { tone: 'neutral', label: 'Paused', dot: 'bg-zinc-500' },
};

export function DrainStatusBadge({ drain }: { drain: Drain }) {
  const h = drainHealth(drain);
  const meta = HEALTH[h];
  const title =
    h === 'pending'
      ? 'No delivery received yet'
      : h === 'paused'
        ? 'Deliveries are acknowledged and discarded while paused'
        : drain.lastReceivedAt
          ? `Last delivery ${relativeTime(drain.lastReceivedAt)}`
          : undefined;
  return (
    <Badge tone={meta.tone} title={title}>
      <span className={clsx('size-1.5 rounded-full', meta.dot)} />
      {meta.label}
    </Badge>
  );
}

export function Callout({ tone = 'info', children, className }: { tone?: 'info' | 'warn' | 'success' | 'error'; children: ReactNode; className?: string }) {
  const styles = {
    info: 'border-zinc-800 bg-zinc-900/60 text-zinc-400',
    warn: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
    success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200',
    error: 'border-rose-500/30 bg-rose-500/10 text-rose-200',
  };
  const icon = tone === 'success' ? <CircleCheck /> : tone === 'info' ? <Info /> : <TriangleAlert />;
  return (
    <div className={clsx('flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed', styles[tone], className)}>
      <span className="mt-px shrink-0 [&_svg]:size-3.5">{icon}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** Numbered setup steps. */
export function Steps({ children }: { children: ReactNode }) {
  return <ol className="flex flex-col">{children}</ol>;
}

export function Step({ n, title, last, children }: { n: number; title: ReactNode; last?: boolean; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <div className="flex flex-col items-center">
        <StepNumber n={n} />
        {!last && <div className="mt-1.5 w-px flex-1 bg-zinc-800" />}
      </div>
      <div className={clsx('flex min-w-0 flex-1 flex-col gap-2', !last && 'pb-5')}>
        <div className="flex min-h-6 items-center text-[13px] font-medium text-zinc-100">{title}</div>
        {children && <div className="flex flex-col gap-2 text-xs leading-relaxed text-zinc-400">{children}</div>}
      </div>
    </li>
  );
}

export const Code = ({ children }: { children: ReactNode }) => <code className="rounded bg-zinc-800/70 px-1 py-px font-mono text-[11px] text-zinc-200">{children}</code>;

/** Bold UI path such as "Team Settings → Drains". */
export const UiPath = ({ children }: { children: ReactNode }) => <span className="font-medium text-zinc-200">{children}</span>;

/** A command with the drain URL filled in; while the URL is hidden it shows a placeholder. */
export function Command({ code, label }: { code: string; label?: string }) {
  return <CodeBlock code={code} label={label} wrap />;
}

/** The drain URL (or the endpoint path for an extra kind), or a note that it is only shown once. */
export function UrlField({ url, hint }: { url: string | null; hint: string }) {
  if (url) return <CopyField value={url} />;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="truncate rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-1.5 font-mono text-xs text-zinc-500">{hint}</div>
      <p className="text-[11px] text-zinc-500">The full URL is shown once, when the drain is created. Rotate the URL to get a new one.</p>
    </div>
  );
}

/** URL placeholder used in commands when the full URL is not available. */
export const URL_PLACEHOLDER = '<drain URL>';

export const withKind = (url: string | null, kind: string) => (url ? `${url.replace(/\/+$/, '')}/${kind}` : `${URL_PLACEHOLDER}/${kind}`);
