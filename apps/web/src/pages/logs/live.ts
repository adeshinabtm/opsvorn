// Live tail: an EventSource on GET /api/v1/logs/tail with a bounded, pausable buffer.
import type { LogEntry, LogTailEvents } from '@shared/logs';
import { useCallback, useEffect, useRef, useState } from 'react';

/** Logs kept on screen in live tail. */
export const LIVE_MAX_ROWS = 1000;
const RATE_WINDOW_MS = 10_000;

export type LiveStatus = 'connecting' | 'live' | 'reconnecting' | 'closed';

export interface LiveTail {
  /** Newest first. */
  logs: LogEntry[];
  /** Logs received while paused, not yet shown. */
  pending: number;
  /** Whether new logs are held back (paused while logs are on screen). */
  paused: boolean;
  status: LiveStatus;
  received: number;
  dropped: number;
  /** Logs per second over the last 10 seconds. */
  rate: number;
  clear: () => void;
}

export function useLiveTail(query: string, enabled: boolean, paused: boolean): LiveTail {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [pending, setPending] = useState(0);
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const [received, setReceived] = useState(0);
  const [dropped, setDropped] = useState(0);
  const [rate, setRate] = useState(0);
  const buffer = useRef<LogEntry[]>([]);
  const arrivals = useRef<Array<[number, number]>>([]);
  // Nothing on screen means nothing to hold steady: keep streaming until the first logs show up.
  const effectivePaused = paused && logs.length > 0;
  const pausedRef = useRef(effectivePaused);

  const flush = useCallback(() => {
    if (!buffer.current.length) return;
    const fresh = buffer.current;
    buffer.current = [];
    setPending(0);
    setLogs((prev) => [...fresh, ...prev].slice(0, LIVE_MAX_ROWS));
  }, []);

  useEffect(() => {
    pausedRef.current = effectivePaused;
    if (!effectivePaused) flush();
  }, [effectivePaused, flush]);

  useEffect(() => {
    if (!enabled) return;
    setLogs([]);
    setPending(0);
    setReceived(0);
    setDropped(0);
    setRate(0);
    setStatus('connecting');
    buffer.current = [];
    arrivals.current = [];
    const es = new EventSource(`/api/v1/logs/tail?query=${encodeURIComponent(query)}`);
    es.addEventListener('ready', () => setStatus('live'));
    es.addEventListener('logs', (e) => {
      let data: LogTailEvents['logs'];
      try {
        data = JSON.parse((e as MessageEvent<string>).data) as LogTailEvents['logs'];
      } catch {
        return;
      }
      const batch = data.logs.slice().reverse();
      if (!batch.length) return;
      setStatus('live');
      arrivals.current.push([Date.now(), batch.length]);
      setReceived((n) => n + batch.length);
      buffer.current = [...batch, ...buffer.current].slice(0, LIVE_MAX_ROWS);
      if (pausedRef.current) setPending(buffer.current.length);
      else {
        const fresh = buffer.current;
        buffer.current = [];
        setLogs((prev) => [...fresh, ...prev].slice(0, LIVE_MAX_ROWS));
      }
    });
    es.addEventListener('dropped', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent<string>).data) as LogTailEvents['dropped'];
        setDropped((n) => n + data.count);
      } catch {
        /* ignore malformed events */
      }
    });
    es.onerror = () => setStatus(es.readyState === EventSource.CLOSED ? 'closed' : 'reconnecting');
    const timer = window.setInterval(() => {
      const cutoff = Date.now() - RATE_WINDOW_MS;
      arrivals.current = arrivals.current.filter(([t]) => t >= cutoff);
      const n = arrivals.current.reduce((s, [, c]) => s + c, 0);
      setRate(n / (RATE_WINDOW_MS / 1000));
    }, 1000);
    return () => {
      es.close();
      window.clearInterval(timer);
    };
  }, [query, enabled]);

  const clear = useCallback(() => {
    buffer.current = [];
    setPending(0);
    setLogs([]);
  }, []);

  return { logs, pending, paused: effectivePaused, status, received, dropped, rate, clear };
}
