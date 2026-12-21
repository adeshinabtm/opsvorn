// Inbound sources: integration keys whose payloads go through a field mapping (presets or custom).
import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import type { IntegrationEvent, IntegrationKey } from '../api/integrations';
import { integrationKeys, pagingSources } from '../db/schema';
import type { Ctx } from '../engine/context';
import { HttpError, errorMessage } from '../lib/util';
import type { InboundSample, MappedEvent, SourceMapping, SourcePreset } from '../shared/paging';
import { mapEvent, PRESET_IDS, presetMapping } from './mapping';

export type SourceRow = typeof pagingSources.$inferSelect;
export type Apply = (ctx: Ctx, key: IntegrationKey, source: string, ev: IntegrationEvent) => Promise<Record<string, unknown>>;

const MAX_SAMPLES = 10;
const MAX_SAMPLE_BYTES = 16_000;

/** Email sources need lower-case tokens: mail systems may change the case of an address. */
export function sourceToken(preset: string): string {
  return preset === 'email' ? `src-${crypto.randomBytes(10).toString('hex')}` : crypto.randomBytes(24).toString('base64url');
}

function clipBody(body: unknown): unknown {
  try {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    if (text === undefined) return null;
    if (text.length <= MAX_SAMPLE_BYTES) return body;
    return { truncated: true, preview: text.slice(0, MAX_SAMPLE_BYTES) };
  } catch {
    return null;
  }
}

/** Stores the payload (newest first, last 10) so the mapping editor can preview against real traffic. */
export async function recordSample(ctx: Ctx, keyId: string, preset: string, contentType: string, body: unknown, result: string, error: string | null): Promise<void> {
  const sample: InboundSample = { at: new Date().toISOString(), contentType: contentType.slice(0, 100), body: clipBody(body), result: result.slice(0, 300) };
  await ctx.mutex.run(`source:${keyId}`, async () => {
    const [row] = await ctx.db.select().from(pagingSources).where(eq(pagingSources.integrationKeyId, keyId));
    const samples = [sample, ...(row?.samples ?? [])].slice(0, MAX_SAMPLES);
    if (!row) {
      await ctx.db
        .insert(pagingSources)
        .values({ integrationKeyId: keyId, preset, mapping: presetMapping(preset), samples, received: 1, lastReceivedAt: new Date(), lastError: error })
        .onConflictDoNothing();
      return;
    }
    await ctx.db
      .update(pagingSources)
      .set({ samples, received: sql`${pagingSources.received} + 1`, lastReceivedAt: new Date(), lastError: error })
      .where(eq(pagingSources.integrationKeyId, keyId));
  });
}

/** Turns a text/plain or unparsed JSON body into an object where possible. */
export function parseBody(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  const t = raw.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      return JSON.parse(t);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function effectiveMapping(key: Pick<IntegrationKey, 'type'>, row: SourceRow | undefined): SourceMapping {
  const base = presetMapping(row?.preset ?? key.type);
  const m = row?.mapping;
  return m && typeof m.summary === 'string' && m.summary.trim() ? m : base;
}

/** Key-order independent JSON: jsonb columns reorder object keys, so plain stringify comparisons drift. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>)
        .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

/** True when a source's mapping differs from its preset's built-in mapping. */
export const isCustomMapping = (preset: string, mapping: SourceMapping): boolean =>
  JSON.stringify(canonical(mapping)) !== JSON.stringify(canonical(presetMapping(preset)));

export const sourceLabel = (preset: string) => (preset === 'custom' ? 'webhook' : preset);

/** Applies a mapped event through the regular integration path and summarizes the outcome. */
export async function applyMapped(ctx: Ctx, key: IntegrationKey, preset: string, ev: MappedEvent, apply: Apply): Promise<Record<string, unknown>> {
  const res = await apply(ctx, key, sourceLabel(preset), {
    action: ev.action,
    dedupKey: ev.dedupKey,
    summary: ev.summary,
    details: ev.details,
    severity: ev.severity,
    meta: { ...ev.meta, inboundSource: key.name },
  });
  return { ...res, action: ev.action, summary: ev.summary, severity: ev.severity, dedupKey: ev.dedupKey };
}

function describe(ev: MappedEvent, res: Record<string, unknown>): string {
  if (ev.action === 'trigger') return `${res.created ? 'Created' : 'Deduplicated into'} alert #${res.alertId} (${ev.severity}): ${ev.summary}`;
  const n = Number(res.matched ?? 0);
  return `${ev.action === 'ack' ? 'Acknowledged' : 'Resolved'} ${n} open alert${n === 1 ? '' : 's'} with key ${ev.dedupKey}`;
}

export interface IngestInput {
  body: unknown;
  query?: Record<string, unknown>;
  contentType: string;
  /** Email sources: the subject line (drives resolve / severity / dedup). */
  subject?: string;
}

/** Maps one payload for a source key, applies it and records the sample. Throws 400 when the mapping rejects it. */
export async function ingestMapped(ctx: Ctx, key: IntegrationKey, row: SourceRow | undefined, input: IngestInput, apply: Apply): Promise<Record<string, unknown>> {
  const preset = row?.preset ?? key.type;
  const { body, contentType } = input;
  const subject = preset === 'email' ? (input.subject ?? String((body as { subject?: unknown })?.subject ?? '')) : undefined;
  const mapped = mapEvent(effectiveMapping(key, row), body, input.query ?? {}, subject !== undefined ? { subject, preset: 'email' } : {});
  if ('error' in mapped) {
    await recordSample(ctx, key.id, preset, contentType, body, `Rejected: ${mapped.error}`, mapped.error);
    throw new HttpError(400, mapped.error);
  }
  try {
    const res = await applyMapped(ctx, key, preset, mapped, apply);
    await recordSample(ctx, key.id, preset, contentType, body, describe(mapped, res), null);
    return { ok: true, ...res };
  } catch (err) {
    await recordSample(ctx, key.id, preset, contentType, body, `Failed: ${errorMessage(err)}`, errorMessage(err));
    throw err;
  }
}

export async function sourceRow(ctx: Ctx, keyId: string): Promise<SourceRow | undefined> {
  const [row] = await ctx.db.select().from(pagingSources).where(eq(pagingSources.integrationKeyId, keyId));
  return row;
}

/**
 * Hook in the generic integration endpoint: keys created as inbound sources (or with a stored mapping) are
 * handled here. Returns null for plain generic keys so the default handler runs.
 */
export async function handleMappedSource(ctx: Ctx, key: IntegrationKey, req: FastifyRequest, apply: Apply): Promise<Record<string, unknown> | null> {
  const row = await sourceRow(ctx, key.id);
  if (!row && !PRESET_IDS.has(key.type)) return null;
  const query = Object.fromEntries(Object.entries((req.query ?? {}) as Record<string, unknown>).filter(([k]) => k !== 'token'));
  return ingestMapped(ctx, key, row, { body: parseBody(req.body), query, contentType: String(req.headers['content-type'] ?? '') }, apply);
}

export async function createSource(ctx: Ctx, input: { serviceId: string; name: string; preset: SourcePreset; mapping?: SourceMapping }): Promise<{ key: IntegrationKey; source: SourceRow }> {
  const [key] = await ctx.db
    .insert(integrationKeys)
    .values({ serviceId: input.serviceId, name: input.name, type: input.preset, token: sourceToken(input.preset) })
    .returning();
  const [source] = await ctx.db
    .insert(pagingSources)
    .values({ integrationKeyId: key!.id, preset: input.preset, mapping: input.mapping ?? presetMapping(input.preset) })
    .returning();
  return { key: key!, source: source! };
}
