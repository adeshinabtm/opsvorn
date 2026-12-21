/**
 * writeSpans hook: records a messaging checkpoint for every produce / consume span (zero extra
 * instrumentation). It runs inside the span write transaction, in a savepoint, so a failure here never
 * fails the span write. Linking and aggregation happen later in the dsm.process loop (process.ts).
 */
import type { SQL } from 'drizzle-orm';
import { dsmCheckpoints } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { NormalizedSpan } from '../traces/derive';
import { extractCheckpoint, maybeMessaging, type ExtractedCheckpoint } from './extract';
import { bulkInsert, chunks } from './sql';

type Tx = { execute: (q: SQL) => Promise<unknown>; transaction: <T>(fn: (tx: { execute: (q: SQL) => Promise<unknown> }) => Promise<T>) => Promise<T> };

export interface CheckpointRow {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  env: string;
  direction: string;
  system: string;
  destination: string;
  groupName: string;
  partition: number | null;
  msgOffset: number | null;
  payloadBytes: number | null;
  startUs: number;
  durationMs: number;
  error: boolean;
  weight: number;
  messages: number;
  links: { t: string; s: string }[];
  upSpanId: string | null;
  walkFrom: string | null;
  schemaId: string | null;
  messageKey: string | null;
  state: string;
}

const insertCheckpoints = bulkInsert<CheckpointRow>(
  dsmCheckpoints,
  ['pathway', 'originUs', 'upStartUs', 'hops', 'attempts', 'checkAfter', 'ingestedAt'],
  'on conflict (trace_id, span_id) do nothing',
);

/** Ancestors followed inside one write batch looking for the consume a publish happened under. */
const MAX_WALK = 32;

const sameNode = (a: ExtractedCheckpoint, b: ExtractedCheckpoint) =>
  a.service === b.service && a.direction === b.direction && a.system === b.system && a.destination === b.destination && a.group === b.group;

/**
 * Turns a batch's checkpoints into rows. A publish gets `upSpanId` when an ancestor in the batch is a
 * consume in the same service (or the same publish one level up: batch sends), or `walkFrom` when the
 * walk left the batch before deciding. A consume whose children are consumes of the same queue (a
 * receive span around per-message process spans) is a container and counts no messages itself.
 */
/** A batch-wide sampling weight, or each span's own (looked up by `traceId:spanId`). */
export type CheckpointWeight = number | ((key: string) => number);

export function checkpointRows(cps: ExtractedCheckpoint[], spans: NormalizedSpan[], weight: CheckpointWeight): CheckpointRow[] {
  const cpByKey = new Map<string, ExtractedCheckpoint>();
  for (const c of cps) cpByKey.set(`${c.traceId}:${c.spanId}`, c);
  const containers = new Set<string>();
  for (const c of cps) {
    if (c.direction !== 'in' || !c.parentSpanId) continue;
    const p = cpByKey.get(`${c.traceId}:${c.parentSpanId}`);
    if (p && sameNode(p, c)) containers.add(`${p.traceId}:${p.spanId}`);
  }
  let spanByKey: Map<string, NormalizedSpan> | null = null;
  return cps.map((c) => {
    let upSpanId: string | null = null;
    let walkFrom: string | null = null;
    if (c.direction === 'out' && c.parentSpanId) {
      if (!spanByKey) {
        spanByKey = new Map();
        for (const s of spans) spanByKey.set(`${s.traceId}:${s.spanId}`, s);
      }
      let cur: string | null = c.parentSpanId;
      for (let depth = 0; cur && depth < MAX_WALK; depth++) {
        const key: string = `${c.traceId}:${cur}`;
        const p = cpByKey.get(key);
        if (p && p.service === c.service && (p.direction === 'in' || sameNode(p, c))) {
          upSpanId = cur;
          break;
        }
        const s: NormalizedSpan | undefined = spanByKey.get(key);
        if (!s) {
          walkFrom = cur;
          break;
        }
        if (s.service !== c.service) break;
        cur = s.parentSpanId;
      }
    }
    const key = `${c.traceId}:${c.spanId}`;
    return {
      traceId: c.traceId,
      spanId: c.spanId,
      parentSpanId: c.parentSpanId,
      service: c.service,
      env: c.env,
      direction: c.direction,
      system: c.system,
      destination: c.destination,
      groupName: c.group,
      partition: c.partition,
      msgOffset: c.offset,
      payloadBytes: c.payloadBytes,
      startUs: c.startUs,
      durationMs: c.durationMs,
      error: c.error,
      weight: typeof weight === 'number' ? weight : weight(key),
      messages: containers.has(key) ? 0 : c.messages,
      links: c.links,
      upSpanId,
      walkFrom,
      schemaId: c.schemaId ?? c.schemaName,
      messageKey: c.messageKey,
      state: 'pending',
    };
  });
}

/** Extracts checkpoints from a normalized span batch; null (no work at all) when nothing is messaging. */
export function prepareDataStreams(ctx: Pick<Ctx, 'log'>, spans: NormalizedSpan[], weight: CheckpointWeight): { count: number; commit(tx: unknown): Promise<void> } | null {
  let rows: CheckpointRow[];
  try {
    let found: ExtractedCheckpoint[] | null = null;
    for (const s of spans) {
      if (!maybeMessaging(s)) continue;
      const cp = extractCheckpoint(s);
      if (cp) (found ??= []).push(cp);
    }
    if (!found) return null;
    rows = checkpointRows(found, spans, weight);
  } catch (err) {
    ctx.log.warn(`data streams: checkpoint extraction failed: ${errorMessage(err)}`);
    return null;
  }
  return {
    count: rows.length,
    async commit(tx: unknown) {
      try {
        await (tx as Tx).transaction(async (sp) => {
          for (const part of chunks(rows, 1000)) await sp.execute(insertCheckpoints(part));
        });
      } catch (err) {
        ctx.log.warn(`data streams: ${rows.length} checkpoints not recorded: ${errorMessage(err)}`);
      }
    },
  };
}
