// Small pieces shared by the replay pages, plus the Play buttons the other RUM pages use.
import { replayHref } from '@shared/replay';
import { clsx } from 'clsx';
import { Logs, Play, Waypoints } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ButtonLink } from '../../../components/ui';
import { traceHref, traceLogsHref, useBackState } from '../common';
import { useReplayLookup } from './api';

/** "+4.2s", "+3:05", "+1:02:03" from the start of a recording. */
export function offsetText(ms: number): string {
  const v = Math.max(0, ms);
  if (v < 60_000) return `+${(v / 1000).toFixed(1)}s`;
  const s = Math.floor(v / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `+${h}:${pad(m)}:${pad(s % 60)}` : `+${m}:${pad(s % 60)}`;
}

/** The smallest relative time range that still includes `ts`. */
export function presetCovering(ts: number): string {
  const age = Date.now() - ts;
  return age < 86_400_000 ? '1d' : age < 2 * 86_400_000 ? '2d' : age < 7 * 86_400_000 ? '7d' : '30d';
}

export function TraceLinks({ traceId, spanId, t }: { traceId: string; spanId: unknown; t: number }) {
  return (
    <>
      <ButtonLink to={traceHref(traceId, spanId)} size="xs" variant="secondary" icon={<Waypoints />}>
        View backend trace
      </ButtonLink>
      <ButtonLink to={traceLogsHref(traceId, t)} size="xs" variant="secondary" icon={<Logs />}>
        View logs
      </ButtonLink>
    </>
  );
}

/** Which of these RUM sessions have a recording: `recorded(id)` is its app id, or null. */
export function useRecorded(ids: string[], app?: string): (sessionId: string) => string | null {
  const lookup = useReplayLookup(ids, app);
  const replays = lookup.data?.replays;
  return (id) => replays?.[id]?.appId ?? null;
}

/** Opens the replay of a session, at a time (ms or ISO) when given. */
export function PlayReplayButton({
  sessionId,
  appId,
  at,
  viewId,
  size = 'xs',
  variant = 'secondary',
  children = 'Play replay',
}: {
  sessionId: string;
  appId: string;
  at?: number | string | null;
  viewId?: string | null;
  size?: 'xs' | 'sm' | 'md';
  variant?: 'primary' | 'secondary' | 'ghost' | 'subtle';
  children?: ReactNode;
}) {
  const here = useBackState();
  return (
    <ButtonLink to={replayHref(sessionId, { appId, at, viewId })} state={here} size={size} variant={variant} icon={<Play />}>
      {children}
    </ButtonLink>
  );
}

/** A Play button shown only when the session was recorded. */
export function ReplayButtonIfRecorded(props: { sessionId: string; appId?: string; at?: number | string | null; viewId?: string | null; children?: ReactNode; size?: 'xs' | 'sm' | 'md'; variant?: 'primary' | 'secondary' | 'ghost' | 'subtle' }) {
  const recorded = useRecorded([props.sessionId], props.appId);
  const appId = recorded(props.sessionId);
  if (!appId) return null;
  return <PlayReplayButton {...props} appId={appId} />;
}

/** A compact link to a replay for table rows (it does not trigger the row's own click). */
export function ReplayLink({
  sessionId,
  appId,
  at,
  pill,
  children = 'Replay',
}: {
  sessionId: string;
  appId: string;
  at?: number | string | null;
  pill?: boolean;
  children?: ReactNode;
}) {
  const here = useBackState();
  return (
    <Link
      to={replayHref(sessionId, { appId, at })}
      state={here}
      onClick={(e) => e.stopPropagation()}
      title="Watch the session replay"
      className={clsx(
        'focus-ring inline-flex items-center gap-1',
        pill
          ? 'rounded-full border border-accent-500/30 bg-accent-500/10 px-1.5 py-px text-[10px] font-medium text-accent-200 hover:border-accent-400/60 hover:bg-accent-500/20'
          : 'text-accent-300 hover:text-accent-200',
      )}
    >
      <Play className={clsx('fill-current', pill ? 'size-2.5' : 'size-3')} />
      {children}
    </Link>
  );
}
