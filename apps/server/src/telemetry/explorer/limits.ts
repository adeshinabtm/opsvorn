// Concurrency limits of the Data explorer (per process): a few queries per user and a global cap,
// lower on embedded PGlite where every query shares one connection with the rest of the app.
// Interactive queries fail fast with 429; background work (reports, monitors, views) waits.
import { HttpError } from '../../lib/util';

export interface SlotLimits {
  perUser: number;
  global: number;
}

const DEFAULTS: Record<'postgres' | 'pglite', SlotLimits> = {
  postgres: { perUser: 3, global: 8 },
  pglite: { perUser: 2, global: 2 },
};

let override: Partial<SlotLimits> | null = null;
let running = 0;
const perUser = new Map<string, number>();
const waiters = new Set<() => void>();

/** Test hook: replaces the limits (null restores the defaults). */
export function setSlotLimits(limits: Partial<SlotLimits> | null): void {
  override = limits;
  wake();
}

export function slotLimits(kind: 'postgres' | 'pglite'): SlotLimits {
  return { ...DEFAULTS[kind], ...override };
}

export function runningQueries(userId?: string): number {
  return userId === undefined ? running : (perUser.get(userId) ?? 0);
}

function wake(): void {
  for (const w of [...waiters]) w();
}

function free(kind: 'postgres' | 'pglite', userId: string): boolean {
  const l = slotLimits(kind);
  return running < l.global && (perUser.get(userId) ?? 0) < l.perUser;
}

/**
 * Takes a query slot for the user, waiting up to `waitMs` for one to free up. Returns the release
 * function; throws 429 when no slot frees up in time.
 */
export async function acquireSlot(kind: 'postgres' | 'pglite', userId: string, waitMs = 0): Promise<() => void> {
  const deadline = Date.now() + waitMs;
  while (!free(kind, userId)) {
    const left = deadline - Date.now();
    if (left <= 0) {
      const mine = perUser.get(userId) ?? 0;
      throw new HttpError(
        429,
        mine >= slotLimits(kind).perUser
          ? `You already have ${mine} queries running; wait for one to finish or cancel it`
          : 'Too many explorer queries are running right now; try again in a moment',
      );
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(left, 1000));
      waiters.add(done);
    });
  }
  running += 1;
  perUser.set(userId, (perUser.get(userId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    running -= 1;
    const n = (perUser.get(userId) ?? 1) - 1;
    if (n > 0) perUser.set(userId, n);
    else perUser.delete(userId);
    wake();
  };
}
