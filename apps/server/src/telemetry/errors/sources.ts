// Error sources: where unified issues come from. Push sources (APM spans, RUM, error logs, SDKs and
// the events API) call the ingest pipeline themselves; pull sources (mobile crash reporting, other
// products) register a `list` function the runtime polls with a per-source time cursor. Events are
// deduplicated by event id, so overlapping polls are harmless.
import type { Ctx } from '../../engine/context';
import { getJsonCursor, setJsonCursor } from './cursor';
import { ingestErrorEvents } from './ingest';
import { ERROR_SOURCES, type ErrorSourceDescriptor, type ErrorSourceKind } from './types';
import { MINUTE, toEpochMs } from './util';

export interface ErrorSourceInfo {
  name: string;
  kind: ErrorSourceKind;
  description: string;
  mode: 'push' | 'pull';
}

const BUILT_IN: Record<ErrorSourceKind, string> = {
  apm: 'Span errors from APM traces (OTLP, Datadog and Zipkin intake)',
  rum: 'Browser and mobile RUM errors',
  logs: 'Error logs carrying an exception (error.kind, error.stack, exception.* or a stack trace)',
  mobile: 'Mobile crash reports',
  sdk: 'Sentry SDKs (store and envelope endpoints) and the events API',
};

const registry = new Map<string, Required<Pick<ErrorSourceDescriptor, 'kind' | 'name'>> & ErrorSourceDescriptor>();

/** Registers (or replaces) an error source. Pull sources need `list`. Returns an unregister function. */
export function registerErrorSource(descriptor: ErrorSourceDescriptor): () => void {
  if (!(ERROR_SOURCES as readonly string[]).includes(descriptor.kind)) throw new Error(`unknown error source kind: ${descriptor.kind}`);
  const name = (descriptor.name ?? descriptor.kind).trim();
  if (!name) throw new Error('error source name is required');
  const entry = { ...descriptor, name, kind: descriptor.kind };
  registry.set(name, entry);
  return () => {
    if (registry.get(name) === entry) registry.delete(name);
  };
}

export function listErrorSources(): ErrorSourceInfo[] {
  const out = new Map<string, ErrorSourceInfo>();
  for (const kind of ERROR_SOURCES) if (kind !== 'mobile') out.set(kind, { name: kind, kind, description: BUILT_IN[kind], mode: 'push' });
  for (const s of registry.values()) out.set(s.name, { name: s.name, kind: s.kind, description: s.description ?? BUILT_IN[s.kind], mode: s.list ? 'pull' : 'push' });
  return [...out.values()];
}

interface PullCursor {
  to: number;
}

/** Overlap re-read on every poll (late-arriving events), and the window read on the first poll. */
const OVERLAP = 2 * MINUTE;
const FIRST_WINDOW = 60 * MINUTE;

export interface PullResult {
  source: string;
  read: number;
  accepted: number;
  error?: string;
}

/** Polls every pull source once (the runtime loop's tick). */
export async function pollErrorSources(ctx: Ctx, opts: { now?: number; limit?: number } = {}): Promise<PullResult[]> {
  const now = opts.now ?? Date.now();
  const limit = opts.limit ?? 1000;
  const out: PullResult[] = [];
  for (const s of registry.values()) {
    if (!s.list) continue;
    const name = `source:${s.name}`;
    try {
      const cur = await getJsonCursor<PullCursor>(ctx, name);
      const from = Math.max(now - FIRST_WINDOW, (cur?.to ?? now - FIRST_WINDOW) - OVERLAP);
      const events = await s.list(ctx, { from, to: now, limit });
      const res = events.length ? await ingestErrorEvents(ctx, events, { source: s.kind, now }) : { accepted: 0 };
      // A full page may have more: continue from the newest event returned.
      const newest = events.reduce((m, e) => Math.max(m, toEpochMs(e.ts, from)), from);
      await setJsonCursor(ctx, name, { to: events.length >= limit ? Math.min(now, newest + 1) : now } satisfies PullCursor);
      out.push({ source: s.name, read: events.length, accepted: res.accepted });
    } catch (err) {
      ctx.log.warn('error source poll failed', { source: s.name, err: String(err) });
      out.push({ source: s.name, read: 0, accepted: 0, error: String(err instanceof Error ? err.message : err) });
    }
  }
  return out;
}

/** Test hook: drop every registered source. */
export function resetErrorSources(): void {
  registry.clear();
}
