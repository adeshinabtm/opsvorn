import { useEffect, useSyncExternalStore } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { toast } from './toast';
import type { StreamEvent } from './types';

export type LiveState = 'connecting' | 'live' | 'reconnecting' | 'offline';

let state: LiveState = 'connecting';
let lastEventAt = 0;
const listeners = new Set<() => void>();

function setState(next: LiveState) {
  if (next === state) return;
  state = next;
  listeners.forEach((l) => l());
}

export function useLiveState(): LiveState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export function lastLiveEventAt(): number {
  return lastEventAt;
}

/**
 * Opens the single app-wide Server-Sent Events stream and keeps TanStack Query caches fresh by
 * invalidating affected queries (throttled per query-key prefix).
 */
export function useLiveUpdates(qc: QueryClient) {
  useEffect(() => {
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();

    const invalidate = (key: string | readonly unknown[], delay = 1000) => {
      const queryKey = typeof key === 'string' ? [key] : key;
      const id = JSON.stringify(queryKey);
      if (timers.has(id)) return;
      timers.set(
        id,
        setTimeout(() => {
          timers.delete(id);
          void qc.invalidateQueries({ queryKey });
        }, delay),
      );
    };

    const handle = (ev: StreamEvent) => {
      lastEventAt = Date.now();
      switch (ev.type) {
        case 'result':
          invalidate('monitors', 5000);
          invalidate(['monitor', ev.monitorId], 3000);
          invalidate('overview', 5000);
          break;
        case 'monitor':
          invalidate('monitors', 500);
          invalidate(['monitor', ev.monitorId], 500);
          invalidate('overview', 500);
          invalidate('slos', 3000);
          invalidate('maintenance', 3000);
          break;
        case 'alert':
          invalidate('alerts', 400);
          invalidate('alert', 400);
          invalidate('alert-counts', 400);
          invalidate('overview', 400);
          invalidate('services', 1500);
          invalidate('service', 1500);
          if (ev.status === 'triggered') {
            toast.alert(`Alert #${ev.alertId} triggered`, { description: ev.summary, href: `/alerts/${ev.alertId}` });
          }
          break;
        case 'incident':
          invalidate('incidents', 400);
          invalidate('status-pages', 1000);
          invalidate('status-page', 1000);
          invalidate('overview', 1000);
          break;
        case 'ping':
          break;
      }
    };

    const connect = () => {
      if (disposed) return;
      setState(es ? 'reconnecting' : 'connecting');
      es = new EventSource('/api/v1/stream');
      es.onopen = () => {
        setState('live');
        lastEventAt = Date.now();
      };
      es.onerror = () => {
        if (!es || disposed) return;
        if (es.readyState === EventSource.CLOSED) {
          setState('offline');
          es.close();
          retryTimer = setTimeout(connect, 5000);
        } else {
          setState('reconnecting');
        }
      };
      es.onmessage = (msg) => {
        if (state !== 'live') setState('live');
        try {
          handle(JSON.parse(msg.data as string) as StreamEvent);
        } catch {
          /* ignore malformed events */
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      es?.close();
      es = null;
      clearTimeout(retryTimer);
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      setState('connecting');
    };
  }, [qc]);
}
