// Background work of the App builder (approval notifications…): kept alive until it settles, so
// shutdown and tests can wait for it. Never rejects.
import type { Ctx } from '../engine/context';

const pending = new WeakMap<Ctx, Set<Promise<unknown>>>();

export function trackApp<T>(ctx: Ctx, promise: Promise<T>): Promise<T | undefined> {
  let set = pending.get(ctx);
  if (!set) pending.set(ctx, (set = new Set()));
  const p = promise.catch((err) => {
    ctx.log.child('appbuilder').error('background work failed', err);
    return undefined;
  });
  set.add(p);
  void p.finally(() => set.delete(p));
  return p;
}

/** Waits for the background work started so far (and the work it starts). */
export async function settleApp(ctx: Ctx): Promise<void> {
  const set = pending.get(ctx);
  for (let i = 0; set && set.size && i < 20; i++) await Promise.all([...set]);
}
