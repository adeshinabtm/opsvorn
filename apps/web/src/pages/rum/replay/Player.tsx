// The session replay player: the recording on the left, the session's events, console, network and
// a DOM inspector on the right, all following one playhead. /rum/replay/:id?app=&at=&view=&paused=1
import { REPLAY_PRIVACY_LABELS, replaySignalCounts, type ReplaySessionDetail } from '@shared/replay';
import { ReplayTimeline } from '@shared/replay-player';
import { formatDuration } from '@shared/rum';
import { ArrowLeft, Clapperboard, ListTree, Share2, ShieldCheck, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../../../components/data';
import { ApiError } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { formatBytes, formatDateTime, pluralize } from '../../../lib/format';
import { useAction, useDocumentTitle } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { Avatar, Badge, Button, ButtonLink } from '../../../components/ui';
import { useRumSession } from '../api';
import { countryFlag, countryName, DeviceIcon, RumHeader, sessionHref, useBackHref, useBackState } from '../common';
import { replayApi, useReplayDetail, useReplaySegments } from './api';
import { clockText, PlayerController, useReplayPlayer } from './engine';
import { buildEventRows, type PanelTab, ReplayPanels } from './panels';
import { type ScrubMarker, Stage } from './Stage';

export default function ReplayPlayerPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const app = params.get('app') ?? undefined;
  const detail = useReplayDetail(id, app);
  const back = useBackHref('/rum/replay');
  useDocumentTitle(detail.data ? `Replay · ${userName(detail.data.replay.user)}` : 'Session replay');
  const missing = detail.error instanceof ApiError && detail.error.status === 404;
  return (
    <div>
      <RumHeader tab="replay" />
      <Link to={back} className="mb-3 inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100">
        <ArrowLeft className="size-3.5" /> All replays
      </Link>
      {detail.isLoading ? (
        <LoadingState label="Loading replay…" />
      ) : missing ? (
        <EmptyState
          icon={<Clapperboard />}
          title="Replay not found"
          description="This session was not recorded, or its recording has passed the retention period and was deleted."
          action={
            <ButtonLink to="/rum/replay" size="sm">
              Browse replays
            </ButtonLink>
          }
        />
      ) : detail.error || !detail.data ? (
        <ErrorState error={detail.error ?? new Error('Replay not found')} onRetry={() => void detail.refetch()} />
      ) : (
        <PlayerView key={`${detail.data.replay.appId}/${detail.data.replay.sessionId}`} detail={detail.data} />
      )}
    </div>
  );
}

function userName(u: { id: string | null; name: string | null; email: string | null }): string {
  return u.name || u.email || u.id || 'Anonymous user';
}

function PlayerView({ detail }: { detail: ReplaySessionDetail }) {
  const r = detail.replay;
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const here = useBackState();
  const admin = useCan('admin');
  const stream = useReplaySegments(r.sessionId, r.appId, detail.segments);
  const tl = useMemo(() => (stream.segments.length ? new ReplayTimeline(stream.segments) : null), [stream.segments]);
  const [c] = useState(() => new PlayerController());
  const snap = useReplayPlayer(c);
  const rumQuery = useRumSession(r.sessionId, r.appId);
  const rum = rumQuery.data ?? null;
  const [tab, setTab] = useState<PanelTab>('events');

  useEffect(() => {
    if (tl) c.setTimeline(tl, r.live);
  }, [c, tl, r.live]);

  // Start where the link points: a time (an error, a shared link), a view, or the beginning.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !tl || stream.loading) return;
    started.current = true;
    const at = Number(params.get('at'));
    const view = params.get('view');
    const span = view ? tl.views.find((v) => v.viewId === view) : undefined;
    c.seek(at > 0 ? at : span ? span.from : tl.start);
    if (params.get('paused') !== '1') c.play();
  }, [c, tl, stream.loading, params]);

  useEffect(() => {
    if (tab === 'inspect') c.pause();
  }, [c, tab]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, button, a, [contenteditable="true"], [role="switch"], [role="tab"], [role="slider"]')) return;
      if (e.key === ' ' || e.key === 'k') c.toggle();
      else if (e.key === 'ArrowLeft' || e.key === 'j') c.seek(c.t - 5000);
      else if (e.key === 'ArrowRight' || e.key === 'l') c.seek(c.t + 5000);
      else if (e.key === 'Escape' && c.picking) c.setPicking(false);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [c]);

  const rows = useMemo(() => buildEventRows(tl, rum), [tl, rum]);
  const markers = useMemo<ScrubMarker[]>(() => {
    const out: ScrubMarker[] = [];
    for (const row of rows) {
      if (row.kind === 'error') out.push({ t: row.t, tone: 'error', label: row.title });
      else if (row.kind === 'frustration' || row.kind === 'rage') out.push({ t: row.t, tone: 'rage', label: row.title });
      else if (row.kind === 'dead') out.push({ t: row.t, tone: 'dead', label: row.title });
    }
    for (const l of tl?.logs ?? []) if (!rum || l.level === 'warn') out.push({ t: l.t, tone: l.level === 'error' ? 'error' : 'warn', label: l.message });
    return out;
  }, [rows, tl, rum]);

  const remove = useAction(() => replayApi.remove(r.sessionId, r.appId), {
    invalidate: [['replay']],
    success: 'Recording deleted',
    onSuccess: () => navigate('/rum/replay'),
  });

  const share = async () => {
    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('app', r.appId);
    url.searchParams.set('at', String(Math.round(c.t)));
    url.searchParams.set('paused', '1');
    try {
      await navigator.clipboard.writeText(url.toString());
      toast.success(`Link to ${clockText(c.t - (tl?.start ?? c.t))} copied`);
    } catch {
      toast.error('Could not copy the link');
    }
  };

  const name = userName(r.user);
  const { errors, frustration } = replaySignalCounts(r);
  const privacy = REPLAY_PRIVACY_LABELS[r.privacy];
  const height = 'h-[calc(100vh-15rem)] min-h-[520px]';
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-[1_1_28rem] items-center gap-3">
          <Avatar name={name} size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-base font-semibold text-zinc-50">{name}</h2>
              {r.live && (
                <Badge tone="rose" icon={<span className="size-1.5 animate-pulse rounded-full bg-rose-400" />}>
                  Recording
                </Badge>
              )}
              {errors > 0 && <Badge tone="rose">{errors === 1 ? '1 error' : `${errors} errors`}</Badge>}
              {frustration > 0 && <Badge tone="orange">{pluralize(frustration, 'frustration signal')}</Badge>}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
              <span>{r.appName}</span>
              <span>{formatDateTime(r.startedAt, { second: '2-digit' })}</span>
              <span className="tabular">{formatDuration(r.durationMs)}</span>
              <span className="flex items-center gap-1">
                <DeviceIcon device={r.device} />
                {[r.browser, r.os].filter(Boolean).join(' on ') || 'Unknown browser'}
              </span>
              {r.country && (
                <span title={countryName(r.country)}>
                  {countryFlag(r.country)} {countryName(r.country)}
                </span>
              )}
              <span>
                {r.viewCount} {r.viewCount === 1 ? 'view' : 'views'} · {pluralize(r.clickCount, 'click')}
              </span>
              <span className="flex items-center gap-1" title={privacy.description}>
                <ShieldCheck className="size-3.5 text-emerald-400" /> {privacy.label}
              </span>
              <span className="text-zinc-500" title={`${pluralize(r.segmentCount, 'segment')}, ${pluralize(r.recordCount, 'record')}`}>
                {formatBytes(r.bytes)}
              </span>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {rum && (
            <ButtonLink to={sessionHref(r.sessionId, r.appId)} state={here} size="sm" icon={<ListTree />}>
              Session timeline
            </ButtonLink>
          )}
          <Button size="sm" icon={<Share2 />} onClick={() => void share()} disabled={!tl}>
            Share at {clockText(snap.t - (tl?.start ?? snap.t))}
          </Button>
          {admin && (
            <Button
              size="sm"
              variant="danger"
              icon={<Trash2 />}
              loading={remove.isPending}
              onClick={async () => {
                const ok = await confirmDialog({
                  title: 'Delete this recording?',
                  message: `The replay of ${name}'s session will be deleted for everyone. The RUM session and its events are kept.`,
                  confirmLabel: 'Delete recording',
                  danger: true,
                });
                if (ok) remove.mutate();
              }}
            >
              Delete
            </Button>
          )}
        </div>
      </div>
      {stream.error ? (
        <ErrorState error={stream.error} />
      ) : (
        <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_380px]">
          <Stage c={c} snap={snap} tl={tl} viewport={r.viewport} loading={stream.loading} live={r.live} markers={markers} className={height} />
          <ReplayPanels c={c} snap={snap} tl={tl} rum={rum} rows={rows} tab={tab} onTab={setTab} className={`${height} max-xl:h-[480px]`} />
        </div>
      )}
    </div>
  );
}
