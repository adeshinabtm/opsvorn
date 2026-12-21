// Live collaboration: the notebook's event stream (who is here, saves by others, new comments)
// and presence heartbeats that also hold the soft lock on the cell being edited.
import { useEffect, useRef, useState } from 'react';
import { HEARTBEAT_MS, type CellLock, type NotebookLiveEvent, type PresenceUser } from '@shared/notebooks';
import { http } from '../../lib/api';

/** One id per browser tab, so two tabs of the same person show up (and lock) separately. */
export const SESSION_ID = (() => {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
})();

export type SavedEvent = Extract<NotebookLiveEvent, { type: 'saved' }>;

export interface LiveState {
  users: PresenceUser[];
  locks: CellLock[];
  connected: boolean;
}

/** Subscribes to /notebooks/:id/live; handlers may change between renders. */
export function useNotebookLive(
  id: string,
  handlers: { onSaved?: (e: SavedEvent) => void; onComments?: (cellId: string | null) => void; onDeleted?: () => void },
): LiveState {
  const [state, setState] = useState<LiveState>({ users: [], locks: [], connected: false });
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource(`/api/v1/notebooks/${id}/live?session=${SESSION_ID}`);
    es.onopen = () => setState((s) => (s.connected ? s : { ...s, connected: true }));
    es.onerror = () => setState((s) => (s.connected ? { ...s, connected: false } : s));
    es.onmessage = (m: MessageEvent<string>) => {
      let e: NotebookLiveEvent | { type: 'ping' };
      try {
        e = JSON.parse(m.data) as NotebookLiveEvent | { type: 'ping' };
      } catch {
        return;
      }
      if (e.type === 'presence') setState({ users: e.users, locks: e.locks, connected: true });
      else if (e.type === 'saved') ref.current.onSaved?.(e);
      else if (e.type === 'comments') ref.current.onComments?.(e.cellId);
      else if (e.type === 'deleted') {
        es.close();
        ref.current.onDeleted?.();
      }
    };
    return () => es.close();
  }, [id]);
  return state;
}

/**
 * Tells the others which cell this tab is on and whether it is editing it (which takes the cell's
 * soft lock). Returns the lock someone else already holds on that cell, if any.
 */
export function usePresence(id: string, cellId: string | null, editing: boolean): CellLock | null {
  const [conflict, setConflict] = useState<CellLock | null>(null);
  useEffect(() => {
    let stopped = false;
    const beat = () =>
      http
        .post<{ conflict: CellLock | null }>(`/notebooks/${id}/presence`, { sessionId: SESSION_ID, cellId, editing })
        .then((r) => !stopped && setConflict(r.conflict))
        .catch(() => undefined);
    void beat();
    const t = setInterval(beat, HEARTBEAT_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [id, cellId, editing]);
  useEffect(
    () => () => {
      void fetch(`/api/v1/notebooks/${id}/presence/${SESSION_ID}`, { method: 'DELETE', credentials: 'same-origin', keepalive: true }).catch(() => undefined);
    },
    [id],
  );
  return conflict;
}
