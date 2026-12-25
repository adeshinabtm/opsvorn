// What a private location does on request and answers right away: read a database, poll an SNMP
// device, trace a path, try a monitor's settings. The runner takes calls from its long poll
// (POST /runner/poll) and posts each answer to /runner/calls, so it still needs no open port.
// Calls live in the leader's memory: they are short, and whoever asked is waiting for the answer.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { locations } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, HttpError } from '../lib/util';
import type { Calls, CallKind, RunnerCall } from './call-types';

/** A location counts as online this long after its runner last asked for work. */
export const ONLINE_MS = 60_000;
/** How long a call waits for a runner to take it. */
const PICKUP_MS = 20_000;
/** Time for the answer to travel, on top of what the work itself may take. */
const ANSWER_GRACE_MS = 10_000;

/** The location can't do it now (offline, outdated, busy, silent): nothing is known about the target. */
export class LocationUnavailable extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

interface PendingCall {
  call: RunnerCall;
  locationId: string;
  name: string;
  taken: boolean;
  timer: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface Broker {
  calls: Map<string, PendingCall>;
  wakers: Map<string, Set<() => void>>;
  /** When a runner that answers calls, and one too old for that, last asked each location for work. */
  current: Map<string, number>;
  outdated: Map<string, number>;
}

const brokers = new WeakMap<Ctx, Broker>();

function broker(ctx: Ctx): Broker {
  let b = brokers.get(ctx);
  if (!b) brokers.set(ctx, (b = { calls: new Map(), wakers: new Map(), current: new Map(), outdated: new Map() }));
  return b;
}

function ago(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 48 * 60 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

/** Whether `locationId` names a private location; Opsvorn's own location (or none) does the work itself. */
export function isRemote(ctx: Ctx, locationId: string | null | undefined): locationId is string {
  return Boolean(locationId) && locationId !== ctx.config.locationId;
}

/** The location to store for "read it from here": null for Opsvorn's own, an error for an unknown one. */
export async function chosenLocation(ctx: Ctx, locationId: string | null | undefined): Promise<string | null> {
  if (!isRemote(ctx, locationId)) return null;
  const [loc] = await ctx.db.select({ id: locations.id }).from(locations).where(eq(locations.id, locationId));
  if (!loc) throw badRequest('That location no longer exists. Choose another one.');
  return loc.id;
}

/**
 * Asks a private location to do something and waits for its answer. Rejects with
 * LocationUnavailable when no runner there can do it, and with the runner's own message when the
 * work failed.
 */
export async function callLocation<K extends CallKind>(ctx: Ctx, locationId: string, kind: K, input: Calls[K]['input'], timeoutMs: number): Promise<Calls[K]['output']> {
  if (!ctx.isLeader()) throw new HttpError(503, 'This instance is not the leader, so it cannot reach private locations. Try again.');
  const [loc] = await ctx.db.select().from(locations).where(eq(locations.id, locationId));
  if (!loc) throw new LocationUnavailable('Its private location no longer exists. Choose another one.');
  if (!loc.lastSeenAt) throw new LocationUnavailable(`No runner has connected to “${loc.name}” yet. Start one from the Locations page.`);
  const silent = Date.now() - loc.lastSeenAt.getTime();
  if (silent > ONLINE_MS) throw new LocationUnavailable(`“${loc.name}” is offline: its runner last connected ${ago(silent)}.`);
  const b = broker(ctx);
  const recent = (at: number | undefined) => at !== undefined && Date.now() - at < ONLINE_MS;
  if (recent(b.outdated.get(locationId)) && !recent(b.current.get(locationId))) {
    throw new LocationUnavailable(`The runner at “${loc.name}” is too old for this. Download the current one from the Locations page.`);
  }
  return new Promise<unknown>((resolve, reject) => {
    const call: RunnerCall = { id: randomUUID(), kind, input, timeoutMs };
    const timer = setTimeout(() => {
      b.calls.delete(call.id);
      reject(new LocationUnavailable(`“${loc.name}” didn't start this within ${PICKUP_MS / 1000} seconds. Try again in a moment.`));
    }, PICKUP_MS);
    timer.unref();
    b.calls.set(call.id, { call, locationId, name: loc.name, taken: false, timer, resolve, reject });
    for (const wake of b.wakers.get(locationId) ?? []) wake();
  }) as Promise<Calls[K]['output']>;
}

/** Notes whether the runner polling this location answers calls (older ones never say so). */
export function noteRunner(ctx: Ctx, locationId: string, answersCalls: boolean): void {
  const b = broker(ctx);
  (answersCalls ? b.current : b.outdated).set(locationId, Date.now());
}

export function hasCalls(ctx: Ctx, locationId: string): boolean {
  for (const c of broker(ctx).calls.values()) if (!c.taken && c.locationId === locationId) return true;
  return false;
}

/** Hands waiting calls to a runner, oldest first; each now has its own time to answer. */
export function takeCalls(ctx: Ctx, locationId: string, max: number): RunnerCall[] {
  const b = broker(ctx);
  const taken: RunnerCall[] = [];
  for (const c of b.calls.values()) {
    if (taken.length >= max) break;
    if (c.taken || c.locationId !== locationId) continue;
    c.taken = true;
    clearTimeout(c.timer);
    c.timer = setTimeout(() => {
      b.calls.delete(c.call.id);
      c.reject(new LocationUnavailable(`“${c.name}” didn't answer within ${Math.round(c.call.timeoutMs / 1000)} seconds.`));
    }, c.call.timeoutMs + ANSWER_GRACE_MS);
    c.timer.unref();
    taken.push(c.call);
  }
  return taken;
}

/** Settles a call with the runner's answer; false when nobody waits for it at that location any more. */
export function answerCall(ctx: Ctx, locationId: string, answer: { id: string; result?: unknown; error?: string }): boolean {
  const b = broker(ctx);
  const c = b.calls.get(answer.id);
  if (!c || !c.taken || c.locationId !== locationId) return false;
  b.calls.delete(answer.id);
  clearTimeout(c.timer);
  if (answer.error !== undefined) c.reject(new Error(answer.error));
  else c.resolve(answer.result);
  return true;
}

/** Calls `fn` when a call is waiting for this location. Returns an unsubscribe function. */
export function onCallActivity(ctx: Ctx, locationId: string, fn: () => void): () => void {
  const { wakers } = broker(ctx);
  const set = wakers.get(locationId) ?? new Set();
  set.add(fn);
  wakers.set(locationId, set);
  return () => {
    set.delete(fn);
    if (!set.size) wakers.delete(locationId);
  };
}
