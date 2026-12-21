/**
 * dsm.process: links pending checkpoints to their upstream checkpoint, assigns pathways and aggregates
 * them into dsm_stats (minute and hour rows), dsm_pathways and span-derived offsets in dsm_backlog.
 *
 *   consume (in)  ← its parent span or span links: a publish (out) checkpoint → queue latency
 *   publish (out) ← the consume it happened under in the same service → processing time
 *
 * Checkpoints whose upstream has not arrived yet wait (with backoff) up to UNLINKED_AFTER_MS, then the
 * consume is counted as unlinked (its pathway starts at the queue) and the publish as an origin.
 */
import { sql, type SQL } from 'drizzle-orm';
import { dsmMessageSamples } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { nodeHash, pathwayHash, type Direction, type DsmNode } from './model';
import { bulkInsert, chunks, jsonParam, jsonValue, ms, num, numOrNull, rows, textArray } from './sql';
import { emitStatsMetrics } from './metrics';
import { pathwayRow, StatsAccumulator, writeBacklog, writePathways, writeStats, type BacklogPoint, type PathwayRow } from './write';

export const UNLINKED_AFTER_MS = 10 * 60_000;
export const PROCESS_BATCH = 5000;
const MAX_DB_WALK = 8;

interface Cp {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  env: string;
  direction: Direction;
  system: string;
  destination: string;
  group: string;
  partition: number | null;
  offset: number | null;
  payloadBytes: number | null;
  startUs: number;
  error: boolean;
  weight: number;
  messages: number;
  links: { t: string; s: string }[];
  upSpanId: string | null;
  walkFrom: string | null;
  schemaId: string | null;
  messageKey: string | null;
  attempts: number;
  ingestedAt: number;
}

/** What linking needs to know about any checkpoint (claimed this tick or already stored). */
interface Known {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  direction: Direction;
  system: string;
  destination: string;
  group: string;
  state: string;
  pathway: string | null;
  originUs: number | null;
  upStartUs: number | null;
  hops: number | null;
  startUs: number;
  messages: number;
}

interface Outcome {
  traceId: string;
  spanId: string;
  state: string;
  pathway: string | null;
  originUs: number | null;
  upStartUs: number | null;
  hops: number | null;
  messages: number;
  attempts: number;
  checkAfter: string | null;
}

const updateOutcomes = (part: Outcome[]) => sql`
  update dsm_checkpoints c set
    state = r."state", pathway = r."pathway", origin_us = r."originUs", up_start_us = r."upStartUs", hops = r."hops",
    messages = r."messages", attempts = r."attempts", check_after = coalesce(r."checkAfter", c.check_after)
  from jsonb_to_recordset(${jsonParam(part)}::jsonb) as r("traceId" text, "spanId" text, "state" text, "pathway" text, "originUs" float8,
    "upStartUs" float8, "hops" int, "messages" int, "attempts" int, "checkAfter" timestamptz)
  where c.trace_id = r."traceId" and c.span_id = r."spanId"`;

const key = (t: string, s: string) => `${t}:${s}`;
const nodeOf = (c: { service: string; direction: Direction; system: string; destination: string; group: string }): DsmNode => ({
  service: c.service,
  direction: c.direction,
  system: c.system,
  destination: c.destination,
  group: c.group,
});
const sameNode = (a: Known | Cp, b: Known | Cp) =>
  a.service === b.service && a.direction === b.direction && a.system === b.system && a.destination === b.destination && a.group === b.group;
const resolved = (k: Known | undefined): k is Known & { pathway: string } => !!k && (k.state === 'done' || k.state === 'dup') && !!k.pathway;

function knownFromRow(r: Record<string, unknown>): Known {
  return {
    traceId: String(r.trace_id),
    spanId: String(r.span_id),
    parentSpanId: (r.parent_span_id as string | null) ?? null,
    service: String(r.service),
    direction: r.direction as Direction,
    system: String(r.system),
    destination: String(r.destination),
    group: String(r.group_name ?? ''),
    state: String(r.state),
    pathway: (r.pathway as string | null) ?? null,
    originUs: numOrNull(r.origin_us),
    upStartUs: numOrNull(r.up_start_us),
    hops: numOrNull(r.hops),
    startUs: num(r.start_us),
    messages: num(r.messages),
  };
}

async function fetchKnown(db: Ctx['db'], refs: { t: string; s: string }[], into: Map<string, Known>): Promise<void> {
  const missing = refs.filter((r) => !into.has(key(r.t, r.s)));
  for (const part of chunks(dedupe(missing), 2000)) {
    const found = await rows(
      db,
      sql`select c.trace_id, c.span_id, c.parent_span_id, c.service, c.direction, c.system, c.destination, c.group_name, c.state,
            c.pathway, c.origin_us, c.up_start_us, c.hops, c.start_us, c.messages
          from jsonb_to_recordset(${jsonParam(part)}::jsonb) as r(t text, s text)
          join dsm_checkpoints c on c.trace_id = r.t and c.span_id = r.s`,
    );
    for (const f of found) {
      const k = knownFromRow(f);
      into.set(key(k.traceId, k.spanId), k);
    }
  }
}

interface SpanRef {
  parentSpanId: string | null;
  service: string;
}

async function fetchSpans(db: Ctx['db'], refs: { t: string; s: string }[], into: Map<string, SpanRef | null>): Promise<void> {
  const missing = dedupe(refs.filter((r) => !into.has(key(r.t, r.s))));
  for (const part of chunks(missing, 2000)) {
    const found = await rows<{ trace_id: string; span_id: string; parent_span_id: string | null; service: string }>(
      db,
      sql`select s.trace_id, s.span_id, s.parent_span_id, s.service
          from jsonb_to_recordset(${jsonParam(part)}::jsonb) as r(t text, s text)
          join spans s on s.trace_id = r.t and s.span_id = r.s`,
    );
    for (const r of part) into.set(key(r.t, r.s), null);
    for (const f of found) into.set(key(f.trace_id, f.span_id), { parentSpanId: f.parent_span_id, service: f.service });
  }
}

function dedupe(refs: { t: string; s: string }[]): { t: string; s: string }[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const k = key(r.t, r.s);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function cpFromRow(r: Record<string, unknown>): Cp {
  return {
    traceId: String(r.trace_id),
    spanId: String(r.span_id),
    parentSpanId: (r.parent_span_id as string | null) ?? null,
    service: String(r.service),
    env: String(r.env ?? ''),
    direction: r.direction as Direction,
    system: String(r.system),
    destination: String(r.destination),
    group: String(r.group_name ?? ''),
    partition: numOrNull(r.partition),
    offset: numOrNull(r.msg_offset),
    payloadBytes: numOrNull(r.payload_bytes),
    startUs: num(r.start_us),
    error: r.error === true || r.error === 't',
    weight: num(r.weight) || 1,
    messages: num(r.messages),
    links: jsonValue<{ t: string; s: string }[]>(r.links, []),
    upSpanId: (r.up_span_id as string | null) ?? null,
    walkFrom: (r.walk_from as string | null) ?? null,
    schemaId: (r.schema_id as string | null) ?? null,
    messageKey: (r.message_key as string | null) ?? null,
    attempts: num(r.attempts),
    ingestedAt: ms(r.ingested_at),
  };
}

type WalkResult = { kind: 'up'; key: string } | { kind: 'origin' } | { kind: 'wait' };

/** Continues the publish → consume ancestor walk that left the write batch, level by level through the DB. */
async function walkAncestors(db: Ctx['db'], outs: Cp[], known: Map<string, Known>, spanRefs: Map<string, SpanRef | null>): Promise<Map<string, WalkResult>> {
  const results = new Map<string, WalkResult>();
  let walkers = outs.filter((o) => o.walkFrom).map((cp) => ({ cp, cur: cp.walkFrom! }));
  for (let level = 0; level < MAX_DB_WALK && walkers.length; level++) {
    const refs = walkers.map((w) => ({ t: w.cp.traceId, s: w.cur }));
    await fetchKnown(db, refs, known);
    await fetchSpans(
      db,
      refs.filter((r) => !known.has(key(r.t, r.s))),
      spanRefs,
    );
    const next: typeof walkers = [];
    for (const w of walkers) {
      const self = key(w.cp.traceId, w.cp.spanId);
      const k = known.get(key(w.cp.traceId, w.cur));
      if (k) {
        if (k.service !== w.cp.service) results.set(self, { kind: 'origin' });
        else if (k.direction === 'in' || sameNode(k, w.cp)) results.set(self, { kind: 'up', key: key(k.traceId, k.spanId) });
        else if (!k.parentSpanId) results.set(self, { kind: 'origin' });
        else next.push({ cp: w.cp, cur: k.parentSpanId });
        continue;
      }
      const s = spanRefs.get(key(w.cp.traceId, w.cur));
      if (!s) results.set(self, { kind: 'wait' });
      else if (s.service !== w.cp.service || !s.parentSpanId) results.set(self, { kind: 'origin' });
      else next.push({ cp: w.cp, cur: s.parentSpanId });
    }
    walkers = next;
  }
  for (const w of walkers) results.set(key(w.cp.traceId, w.cp.spanId), { kind: 'origin' });
  return results;
}

export interface ProcessResult {
  claimed: number;
  linked: number;
  unlinked: number;
  origins: number;
  dups: number;
  waiting: number;
}

const retryDelayMs = (attempts: number) => Math.min(60_000, 10_000 * 2 ** Math.max(0, attempts - 1));

/** One processing pass. `now` (epoch ms) decides what is due and when waiting gives up. */
export async function processCheckpoints(ctx: Pick<Ctx, 'db' | 'log'>, opts: { now?: number; limit?: number } = {}): Promise<ProcessResult> {
  const now = opts.now ?? Date.now();
  const db = ctx.db;
  const claimed = (
    await rows(
      db,
      sql`select trace_id, span_id, parent_span_id, service, env, direction, system, destination, group_name, partition, msg_offset,
            payload_bytes, start_us, error, weight, messages, links, up_span_id, walk_from, schema_id, message_key, attempts, ingested_at
          from dsm_checkpoints where state = 'pending' and check_after <= ${new Date(now).toISOString()}::timestamptz
          order by check_after limit ${opts.limit ?? PROCESS_BATCH}`,
    )
  ).map(cpFromRow);
  const result: ProcessResult = { claimed: claimed.length, linked: 0, unlinked: 0, origins: 0, dups: 0, waiting: 0 };
  if (!claimed.length) return result;
  claimed.sort((a, b) => a.startUs - b.startUs);

  const known = new Map<string, Known>();
  for (const c of claimed) {
    known.set(key(c.traceId, c.spanId), {
      traceId: c.traceId,
      spanId: c.spanId,
      parentSpanId: c.parentSpanId,
      service: c.service,
      direction: c.direction,
      system: c.system,
      destination: c.destination,
      group: c.group,
      state: 'pending',
      pathway: null,
      originUs: null,
      upStartUs: null,
      hops: null,
      startUs: c.startUs,
      messages: c.messages,
    });
  }
  const spanRefs = new Map<string, SpanRef | null>();

  // References: consumes look at their parent and links, publishes at the consume found in their batch.
  const refs: { t: string; s: string }[] = [];
  for (const c of claimed) {
    if (c.direction === 'in') {
      if (c.parentSpanId) refs.push({ t: c.traceId, s: c.parentSpanId });
      for (const l of c.links) refs.push(l);
    } else if (c.upSpanId) refs.push({ t: c.traceId, s: c.upSpanId });
  }
  await fetchKnown(db, refs, known);
  await fetchSpans(
    db,
    claimed.filter((c) => c.direction === 'in').flatMap((c) => [...(c.parentSpanId ? [{ t: c.traceId, s: c.parentSpanId }] : []), ...c.links]).filter((r) => !known.has(key(r.t, r.s))),
    spanRefs,
  );
  const walks = await walkAncestors(
    db,
    claimed.filter((c) => c.direction === 'out' && !c.upSpanId),
    known,
    spanRefs,
  );

  // A consume with consumes of the same queue under it (a receive around per-message process spans)
  // is a container: it gets a pathway but its children carry the messages.
  const containers = new Set<string>();
  const inRefs = claimed.filter((c) => c.direction === 'in' && c.messages > 0).map((c) => ({ t: c.traceId, s: c.spanId }));
  for (const part of chunks(inRefs, 2000)) {
    const kids = await rows<{ trace_id: string; parent_span_id: string; service: string; system: string; destination: string; group_name: string }>(
      db,
      sql`select c.trace_id, c.parent_span_id, c.service, c.system, c.destination, c.group_name
          from jsonb_to_recordset(${jsonParam(part)}::jsonb) as r(t text, s text)
          join dsm_checkpoints c on c.trace_id = r.t and c.parent_span_id = r.s and c.direction = 'in'`,
    );
    for (const k of kids) {
      const p = known.get(key(k.trace_id, k.parent_span_id));
      if (p && p.service === k.service && p.system === k.system && p.destination === k.destination && p.group === k.group_name) containers.add(key(k.trace_id, k.parent_span_id));
    }
  }

  const stats = new StatsAccumulator();
  const pathways: { hash: string; parent: string; node: DsmNode; hops: number; atMs: number }[] = [];
  const outcomes: Outcome[] = [];
  const offsets: BacklogPoint[] = [];
  const schemas = new Map<string, { system: string; topic: string; schemaId: string; services: Set<string>; messages: number; atMs: number }>();

  for (const c of claimed) {
    const self = key(c.traceId, c.spanId);
    const timedOut = now - c.ingestedAt >= UNLINKED_AFTER_MS;
    const node = nodeOf(c);
    const nodeId = nodeHash(node);
    const atMs = c.startUs / 1000;
    if (containers.has(self)) c.messages = 0;
    const msgs = c.messages * c.weight;
    let outcome: { state: 'done' | 'dup'; pathway: string; parent: string; originUs: number; upStartUs: number | null; hops: number } | null = null;
    let wait = false;

    if (c.direction === 'in') {
      const refKeys = [...(c.parentSpanId ? [key(c.traceId, c.parentSpanId)] : []), ...c.links.map((l) => key(l.t, l.s))];
      const uniq = [...new Set(refKeys)];
      const producers: (Known & { pathway: string })[] = [];
      for (const rk of uniq) {
        const k = known.get(rk);
        if (k) {
          if (k.direction === 'out' && resolved(k)) producers.push(k);
          else if (k.state === 'pending' && !timedOut) wait = true;
        } else if (!timedOut && spanRefs.get(rk) == null) wait = true;
      }
      const parent = c.parentSpanId ? known.get(key(c.traceId, c.parentSpanId)) : undefined;
      if (!wait && producers.length) {
        // One message per linked producer for batch consumers; otherwise the parent producer carries them all.
        const each = c.links.length ? c.weight : msgs;
        let first: (Known & { pathway: string }) | null = null;
        for (const p of producers) {
          const pathway = pathwayHash(p.pathway, node);
          const hops = (p.hops ?? 1) + 1;
          pathways.push({ hash: pathway, parent: p.pathway, node, hops, atMs });
          if (c.messages > 0) {
            stats.add({
              atMs,
              pathway,
              node: nodeId,
              env: c.env,
              count: each,
              error: c.error,
              edgeMs: (c.startUs - p.startUs) / 1000,
              pathMs: p.originUs != null ? (c.startUs - p.originUs) / 1000 : null,
              payloadBytes: c.payloadBytes,
              traceId: c.traceId,
              spanId: c.spanId,
            });
          }
          if (!first || (p.originUs ?? p.startUs) < (first.originUs ?? first.startUs)) first = p;
        }
        const pathway = pathwayHash(first!.pathway, node);
        outcome = { state: 'done', pathway, parent: first!.pathway, originUs: first!.originUs ?? first!.startUs, upStartUs: first!.startUs, hops: (first!.hops ?? 1) + 1 };
        result.linked++;
      } else if (!wait && parent && parent.direction === 'in' && sameNode(parent, c) && resolved(parent)) {
        if (parent.messages === 0 || containers.has(key(parent.traceId, parent.spanId))) {
          // Per-message process span under a container receive: counted here, on the receive's pathway.
          if (msgs > 0) {
            stats.add({
              atMs,
              pathway: parent.pathway,
              node: nodeId,
              env: c.env,
              count: msgs,
              error: c.error,
              unlinked: parent.upStartUs == null,
              edgeMs: parent.upStartUs != null ? (c.startUs - parent.upStartUs) / 1000 : null,
              pathMs: parent.upStartUs != null && parent.originUs != null ? (c.startUs - parent.originUs) / 1000 : null,
              payloadBytes: c.payloadBytes,
              traceId: c.traceId,
              spanId: c.spanId,
            });
          }
          outcome = { state: 'done', pathway: parent.pathway, parent: '', originUs: parent.originUs ?? parent.startUs, upStartUs: parent.upStartUs, hops: parent.hops ?? 1 };
          result.linked++;
        } else {
          outcome = { state: 'dup', pathway: parent.pathway, parent: '', originUs: parent.originUs ?? parent.startUs, upStartUs: parent.upStartUs, hops: parent.hops ?? 1 };
          result.dups++;
        }
      } else if (!wait) {
        const pathway = pathwayHash('', node);
        pathways.push({ hash: pathway, parent: '', node, hops: 1, atMs });
        if (msgs > 0) stats.add({ atMs, pathway, node: nodeId, env: c.env, count: msgs, error: c.error, unlinked: true, payloadBytes: c.payloadBytes, traceId: c.traceId, spanId: c.spanId });
        outcome = { state: 'done', pathway, parent: '', originUs: c.startUs, upStartUs: null, hops: 1 };
        result.unlinked++;
      }
      if (outcome && c.offset !== null && c.partition !== null && c.group && outcome.state === 'done') {
        offsets.push({ system: c.system, topic: c.destination, group: c.group, partition: c.partition, kind: 'commit', env: c.env, value: c.offset + 1, atMs });
      }
    } else {
      const walk = c.upSpanId ? ({ kind: 'up', key: key(c.traceId, c.upSpanId) } as WalkResult) : (walks.get(self) ?? { kind: 'origin' });
      let up: Known | undefined;
      if (walk.kind === 'up') {
        up = known.get(walk.key);
        if (up && !resolved(up) && !timedOut) wait = true;
      } else if (walk.kind === 'wait' && !timedOut) wait = true;
      if (!wait) {
        if (resolved(up) && up.direction === 'in') {
          const pathway = pathwayHash(up.pathway, node);
          const hops = (up.hops ?? 1) + 1;
          pathways.push({ hash: pathway, parent: up.pathway, node, hops, atMs });
          stats.add({
            atMs,
            pathway,
            node: nodeId,
            env: c.env,
            count: msgs,
            error: c.error,
            edgeMs: (c.startUs - up.startUs) / 1000,
            pathMs: up.originUs != null ? (c.startUs - up.originUs) / 1000 : null,
            payloadBytes: c.payloadBytes,
            traceId: c.traceId,
            spanId: c.spanId,
          });
          outcome = { state: 'done', pathway, parent: up.pathway, originUs: up.originUs ?? up.startUs, upStartUs: up.startUs, hops };
          result.linked++;
        } else if (resolved(up) && up.direction === 'out') {
          outcome = { state: 'dup', pathway: up.pathway, parent: '', originUs: up.originUs ?? up.startUs, upStartUs: up.upStartUs, hops: up.hops ?? 1 };
          result.dups++;
        } else {
          const pathway = pathwayHash('', node);
          pathways.push({ hash: pathway, parent: '', node, hops: 1, atMs });
          stats.add({ atMs, pathway, node: nodeId, env: c.env, count: msgs, error: c.error, payloadBytes: c.payloadBytes, traceId: c.traceId, spanId: c.spanId });
          outcome = { state: 'done', pathway, parent: '', originUs: c.startUs, upStartUs: null, hops: 1 };
          result.origins++;
        }
      }
      if (outcome && c.offset !== null && c.partition !== null) {
        offsets.push({ system: c.system, topic: c.destination, partition: c.partition, kind: 'produce', env: c.env, value: c.offset + 1, atMs });
      }
    }

    const k = known.get(self)!;
    if (outcome) {
      Object.assign(k, { state: outcome.state, pathway: outcome.pathway, originUs: outcome.originUs, upStartUs: outcome.upStartUs, hops: outcome.hops, messages: c.messages });
      outcomes.push({ traceId: c.traceId, spanId: c.spanId, state: outcome.state, pathway: outcome.pathway, originUs: outcome.originUs, upStartUs: outcome.upStartUs, hops: outcome.hops, messages: c.messages, attempts: c.attempts, checkAfter: null });
      if (c.schemaId && outcome.state === 'done') {
        const sk = `${c.system}|${c.destination}|${c.schemaId}`;
        const cur = schemas.get(sk) ?? { system: c.system, topic: c.destination, schemaId: c.schemaId, services: new Set<string>(), messages: 0, atMs };
        cur.services.add(c.service);
        cur.messages += msgs;
        cur.atMs = Math.max(cur.atMs, atMs);
        schemas.set(sk, cur);
      }
    } else {
      result.waiting++;
      const attempts = c.attempts + 1;
      outcomes.push({ traceId: c.traceId, spanId: c.spanId, state: 'pending', pathway: null, originUs: null, upStartUs: null, hops: null, messages: c.messages, attempts, checkAfter: new Date(now + retryDelayMs(attempts)).toISOString() });
    }
  }

  // Chains of new pathways extend their parent's chain (computed this pass or already stored).
  const chains = new Map<string, Record<string, string>[]>();
  const parents = [...new Set(pathways.map((p) => p.parent).filter(Boolean))];
  for (const part of chunks(parents, 1000)) {
    const found = await rows<{ hash: string; chain: unknown }>(db, sql`select hash, chain from dsm_pathways where hash = any(${textArray(part)}::text[])`);
    for (const f of found) chains.set(f.hash, jsonValue<Record<string, string>[]>(f.chain, []));
  }
  const pathwayRows: PathwayRow[] = [];
  for (const p of [...pathways].sort((a, b) => a.hops - b.hops)) {
    const row = pathwayRow(p.hash, p.parent, p.node, p.parent ? (chains.get(p.parent) ?? null) : null, p.hops, 'spans', p.atMs);
    if (!chains.has(p.hash)) chains.set(p.hash, row.chain);
    pathwayRows.push(row);
  }

  await db.transaction(async (tx) => {
    await writePathways(tx, pathwayRows);
    await writeStats(tx, stats, 'spans');
    if (offsets.length) await writeBacklog(tx, offsets, 'spans');
    for (const s of schemas.values()) {
      await tx.execute(sql`
        insert into dsm_schemas (system, topic, schema_id, services, messages, first_seen, last_seen)
        values (${s.system}, ${s.topic}, ${s.schemaId}, ${textArray([...s.services])}::text[], ${s.messages},
          ${new Date(s.atMs).toISOString()}::timestamptz, ${new Date(s.atMs).toISOString()}::timestamptz)
        on conflict (system, topic, schema_id) do update set
          services = array(select distinct v from unnest(dsm_schemas.services || excluded.services) as v order by v),
          messages = dsm_schemas.messages + excluded.messages,
          last_seen = greatest(dsm_schemas.last_seen, excluded.last_seen)`);
    }
    await sampleMessages(tx, claimed, outcomes);
    for (const part of chunks(outcomes, 1000)) await tx.execute(updateOutcomes(part));
  });
  if (stats.size) await emitStatsMetrics(ctx, stats, 'spans', now);
  return result;
}

const insertSamples = bulkInsert<{
  system: string;
  topic: string;
  service: string;
  direction: string;
  env: string;
  traceId: string;
  spanId: string;
  at: string;
  partition: number | null;
  msgOffset: number | null;
  messageKey: string | null;
  payloadBytes: number | null;
  schemaId: string | null;
}>(
  dsmMessageSamples,
  ['id', 'preview', 'headers'],
  '',
);

/** Keeps a few recent message records per topic (metadata only: partition, offset, key, size, schema, trace). */
async function sampleMessages(tx: { execute: (q: SQL) => Promise<unknown> }, claimed: Cp[], outcomes: Outcome[]): Promise<void> {
  const done = new Set(outcomes.filter((o) => o.state === 'done').map((o) => key(o.traceId, o.spanId)));
  const perTopic = new Map<string, number>();
  const picked = [];
  for (const c of [...claimed].reverse()) {
    if (!done.has(key(c.traceId, c.spanId))) continue;
    const t = `${c.system}|${c.destination}|${c.direction}`;
    const n = perTopic.get(t) ?? 0;
    if (n >= 1) continue;
    perTopic.set(t, n + 1);
    picked.push({
      system: c.system,
      topic: c.destination,
      service: c.service,
      direction: c.direction,
      env: c.env,
      traceId: c.traceId,
      spanId: c.spanId,
      at: new Date(c.startUs / 1000).toISOString(),
      partition: c.partition,
      msgOffset: c.offset,
      messageKey: c.messageKey,
      payloadBytes: c.payloadBytes,
      schemaId: c.schemaId,
    });
  }
  if (picked.length) await tx.execute(insertSamples(picked));
}

