// Live collaboration: who has a notebook open, which cell each person is on, advisory edit locks
// on cells, and change notifications for the notebook's SSE stream. State is in memory per server
// (like the realtime stream); heartbeats renew it and a runtime loop sweeps what stopped renewing.
import { EventEmitter } from 'node:events';
import type { Ctx } from '../engine/context';
import { LOCK_TTL_MS, PRESENCE_TTL_MS, type CellLock, type NotebookLiveEvent, type PresenceUser } from '../shared/notebooks';

interface Session extends PresenceUser {
  seenAt: number;
}

interface Room {
  sessions: Map<string, Session>;
  /** By cell id. */
  locks: Map<string, CellLock>;
}

export interface Heartbeat {
  sessionId: string;
  userId: string;
  name: string;
  cellId: string | null;
  /** Whether the person is editing `cellId` (takes the cell's lock when it is free). */
  editing: boolean;
}

export interface PresenceState {
  users: PresenceUser[];
  locks: CellLock[];
}

export interface HeartbeatResult extends PresenceState {
  /** Someone else holds the lock of the cell being edited. */
  conflict: CellLock | null;
}

/** Most open sessions tracked per notebook (more tabs still work, without presence). */
const MAX_SESSIONS = 100;

export class NotebookLive {
  private rooms = new Map<string, Room>();
  private ee = new EventEmitter();

  constructor() {
    this.ee.setMaxListeners(0);
  }

  subscribe(notebookId: string, fn: (e: NotebookLiveEvent) => void): () => void {
    this.ee.on(notebookId, fn);
    return () => this.ee.off(notebookId, fn);
  }

  publish(notebookId: string, e: NotebookLiveEvent): void {
    this.ee.emit(notebookId, e);
  }

  listeners(notebookId: string): number {
    return this.ee.listenerCount(notebookId);
  }

  state(notebookId: string, now = Date.now()): PresenceState {
    const room = this.rooms.get(notebookId);
    if (!room) return { users: [], locks: [] };
    const users = [...room.sessions.values()]
      .filter((s) => now - s.seenAt < PRESENCE_TTL_MS)
      .map(({ seenAt: _seen, ...u }) => u)
      .sort((a, b) => a.since - b.since);
    const locks = [...room.locks.values()].filter((l) => l.expiresAt > now);
    return { users, locks };
  }

  private room(notebookId: string): Room {
    let room = this.rooms.get(notebookId);
    if (!room) {
      room = { sessions: new Map(), locks: new Map() };
      this.rooms.set(notebookId, room);
    }
    return room;
  }

  private signature(notebookId: string, now: number): string {
    const s = this.state(notebookId, now);
    return JSON.stringify([s.users.map((u) => [u.sessionId, u.cellId]), s.locks.map((l) => [l.cellId, l.sessionId])]);
  }

  private announce(notebookId: string, now: number): void {
    this.publish(notebookId, { type: 'presence', ...this.state(notebookId, now) });
  }

  heartbeat(notebookId: string, hb: Heartbeat, now = Date.now()): HeartbeatResult {
    const before = this.signature(notebookId, now);
    const room = this.room(notebookId);
    const existing = room.sessions.get(hb.sessionId);
    if (existing && existing.userId !== hb.userId) {
      // A session id belongs to one person; another person reusing it starts over.
      this.dropSession(room, hb.sessionId);
    }
    if (!room.sessions.has(hb.sessionId) && room.sessions.size >= MAX_SESSIONS) {
      return { ...this.state(notebookId, now), conflict: null };
    }
    const prev = room.sessions.get(hb.sessionId);
    room.sessions.set(hb.sessionId, { sessionId: hb.sessionId, userId: hb.userId, name: hb.name, cellId: hb.cellId, since: prev?.since ?? now, seenAt: now });

    let conflict: CellLock | null = null;
    for (const [cellId, lock] of room.locks) {
      const mine = lock.sessionId === hb.sessionId;
      if (lock.expiresAt <= now || (mine && (!hb.editing || cellId !== hb.cellId))) room.locks.delete(cellId);
    }
    if (hb.editing && hb.cellId) {
      const held = room.locks.get(hb.cellId);
      if (held && held.sessionId !== hb.sessionId) conflict = held;
      else room.locks.set(hb.cellId, { cellId: hb.cellId, sessionId: hb.sessionId, userId: hb.userId, name: hb.name, expiresAt: now + LOCK_TTL_MS });
    }
    if (this.signature(notebookId, now) !== before) this.announce(notebookId, now);
    return { ...this.state(notebookId, now), conflict };
  }

  private dropSession(room: Room, sessionId: string): void {
    room.sessions.delete(sessionId);
    for (const [cellId, lock] of room.locks) if (lock.sessionId === sessionId) room.locks.delete(cellId);
  }

  /** A tab closed (its stream ended): its presence and locks go at once. */
  leave(notebookId: string, sessionId: string, now = Date.now()): void {
    const room = this.rooms.get(notebookId);
    if (!room || !room.sessions.has(sessionId)) return;
    const before = this.signature(notebookId, now);
    this.dropSession(room, sessionId);
    if (!room.sessions.size && !room.locks.size) this.rooms.delete(notebookId);
    if (this.signature(notebookId, now) !== before) this.announce(notebookId, now);
  }

  /** Forgets everything about a deleted notebook. */
  close(notebookId: string): void {
    this.rooms.delete(notebookId);
    this.publish(notebookId, { type: 'deleted' });
  }

  /** Expires sessions that stopped sending heartbeats and lapsed locks; returns how many went. */
  sweep(now = Date.now()): number {
    let removed = 0;
    for (const [id, room] of this.rooms) {
      const before = this.signature(id, now - 1);
      for (const [sid, s] of room.sessions) {
        if (now - s.seenAt >= PRESENCE_TTL_MS) {
          this.dropSession(room, sid);
          removed += 1;
        }
      }
      for (const [cellId, lock] of room.locks) if (lock.expiresAt <= now) room.locks.delete(cellId);
      if (!room.sessions.size && !room.locks.size) this.rooms.delete(id);
      if (this.signature(id, now) !== before) this.announce(id, now);
    }
    return removed;
  }

  size(): number {
    return this.rooms.size;
  }
}

const instances = new WeakMap<Ctx, NotebookLive>();

/** The live state of one Opsvorn instance. */
export function liveFor(ctx: Ctx): NotebookLive {
  let live = instances.get(ctx);
  if (!live) {
    live = new NotebookLive();
    instances.set(ctx, live);
  }
  return live;
}
