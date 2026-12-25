// Webhook integrations: one per connected provider account/repository, each with a secret URL
// token (vdt_…) and, when the provider signs deliveries, a sealed signing secret.
import crypto from 'node:crypto';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { devtoolsDeliveries, devtoolsDeliveryIds, devtoolsIntegrations } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { sha256 } from '../../lib/crypto';
import { badRequest, notFound } from '../../lib/util';
import {
  DEFAULT_RECORD,
  defaultIntegrationConfig,
  providerInfo,
  type DeliveryOutcome,
  type DevtoolsDelivery,
  type DevtoolsIntegration,
  type DevtoolsIntegrationConfig,
  type DevtoolsProduced,
  type DevtoolsProvider,
  type SecretSource,
} from '../../shared/devtools';
import { openValue, sealValue } from '../intake/secrets';
import { DAY, envRuleRegex, isoOrNull } from './util';

export const TOKEN_PREFIX = 'vdt_';
export const MAX_DELIVERIES = 200;
export const DELIVERY_ID_TTL_MS = DAY;

export type IntegrationRow = typeof devtoolsIntegrations.$inferSelect;

/** Who sent the data being ingested (webhook integration, or an API caller). */
export interface IngestSource {
  provider: string;
  integrationId: string | null;
  config: DevtoolsIntegrationConfig;
}

export const sourceOf = (row: IntegrationRow): IngestSource => ({ provider: row.provider, integrationId: row.id, config: normalizeConfig(row.config) });

export const apiSource = (provider = 'api'): IngestSource => ({ provider, integrationId: null, config: defaultIntegrationConfig() });

export function generateToken(): { token: string; prefix: string; hash: string } {
  const token = `${TOKEN_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
  return { token, prefix: token.slice(0, 10), hash: sha256(token) };
}

export const generateSecret = () => crypto.randomBytes(24).toString('hex');

export const webhookUrl = (ctx: Ctx, provider: string, token: string) => `${ctx.config.baseUrl.replace(/\/+$/, '')}/webhooks/${provider}/${token}`;

/** Fills in defaults and drops malformed entries from a stored or submitted config. */
export function normalizeConfig(input: Partial<DevtoolsIntegrationConfig> | null | undefined): DevtoolsIntegrationConfig {
  const d = defaultIntegrationConfig();
  const c = input ?? {};
  return {
    services: Array.isArray(c.services) ? c.services.filter((r) => r && typeof r.match === 'string' && typeof r.service === 'string' && r.match.trim() && r.service.trim()).map((r) => ({ match: r.match.trim(), service: r.service.trim() })) : d.services,
    envRules: Array.isArray(c.envRules) ? c.envRules.filter((r) => r && typeof r.match === 'string' && typeof r.env === 'string' && r.match.trim() && r.env.trim()).map((r) => ({ match: r.match.trim(), env: r.env.trim() })) : d.envRules,
    branches: Array.isArray(c.branches) ? c.branches.filter((b) => typeof b === 'string' && b.trim()).map((b) => b.trim()) : d.branches,
    record: { ...DEFAULT_RECORD, ...(c.record ?? {}) },
    defaultService: typeof c.defaultService === 'string' && c.defaultService.trim() ? c.defaultService.trim() : null,
    defaultEnv: typeof c.defaultEnv === 'string' && c.defaultEnv.trim() ? c.defaultEnv.trim() : null,
  };
}

/** Applies a partial config update, rejecting env rules that are not valid regular expressions. */
export function mergeConfig(current: DevtoolsIntegrationConfig, patch: Partial<DevtoolsIntegrationConfig>): DevtoolsIntegrationConfig {
  const next = normalizeConfig({ ...current, ...patch, record: { ...current.record, ...(patch.record ?? {}) } });
  for (const r of next.envRules) if (!envRuleRegex(r.match)) throw badRequest(`Invalid environment rule "${r.match}": not a valid regular expression`);
  return next;
}

export function openSecret(ctx: Ctx, row: IntegrationRow): string | null {
  if (!row.secret) return null;
  try {
    return openValue(ctx.secret, row.secret);
  } catch {
    return null;
  }
}

export function toIntegration(ctx: Ctx, row: IntegrationRow): DevtoolsIntegration {
  return {
    id: row.id,
    provider: row.provider as DevtoolsProvider,
    name: row.name,
    webhookUrlMasked: webhookUrl(ctx, row.provider, `${row.tokenPrefix}${'•'.repeat(8)}`),
    hasSecret: Boolean(row.secret),
    secretSource: row.secretSource as SecretSource,
    config: normalizeConfig(row.config),
    enabled: row.enabled,
    lastReceivedAt: isoOrNull(row.lastReceivedAt),
    lastError: row.lastError,
    lastErrorAt: isoOrNull(row.lastErrorAt),
    counts: { accepted: row.acceptedCount, ignored: row.ignoredCount, rejected: row.rejectedCount, duplicate: row.duplicateCount },
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listIntegrations(ctx: Ctx): Promise<IntegrationRow[]> {
  return ctx.db.select().from(devtoolsIntegrations).orderBy(devtoolsIntegrations.createdAt);
}

export async function loadIntegration(ctx: Ctx, id: string): Promise<IntegrationRow> {
  const [row] = await ctx.db.select().from(devtoolsIntegrations).where(eq(devtoolsIntegrations.id, id));
  if (!row) throw notFound('Integration');
  return row;
}

export interface CreateIntegrationInput {
  provider: DevtoolsProvider;
  name: string;
  /** Provider-generated secret (paste mode) or a user-chosen one; omitted: generated when the provider signs. */
  secret?: string | null;
  config?: Partial<DevtoolsIntegrationConfig>;
  createdBy?: string | null;
}

export async function createIntegration(ctx: Ctx, input: CreateIntegrationInput): Promise<{ row: IntegrationRow; token: string; secret: string | null }> {
  const info = providerInfo(input.provider);
  if (!info) throw badRequest(`Unknown provider "${input.provider}"`);
  const config = mergeConfig(defaultIntegrationConfig(), input.config ?? {});
  let secret: string | null = null;
  let secretSource: SecretSource = 'none';
  let generated: string | null = null;
  if (typeof input.secret === 'string' && input.secret.trim()) {
    secret = input.secret.trim();
    secretSource = 'provider';
  } else if (info.secretMode === 'generate') {
    secret = generated = generateSecret();
    secretSource = 'opsvorn';
  }
  const { token, prefix, hash } = generateToken();
  const [row] = await ctx.db
    .insert(devtoolsIntegrations)
    .values({
      provider: input.provider,
      name: input.name.trim() || info.label,
      tokenHash: hash,
      tokenPrefix: prefix,
      secret: secret ? sealValue(ctx.secret, secret) : null,
      secretSource,
      config,
      createdBy: input.createdBy ?? null,
    })
    .returning();
  return { row: row!, token, secret: generated };
}

export interface UpdateIntegrationInput {
  name?: string;
  enabled?: boolean;
  /** A new secret (string), or null to remove it. */
  secret?: string | null;
  config?: Partial<DevtoolsIntegrationConfig>;
}

export async function updateIntegration(ctx: Ctx, id: string, input: UpdateIntegrationInput): Promise<IntegrationRow> {
  const row = await loadIntegration(ctx, id);
  const patch: Partial<typeof devtoolsIntegrations.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = input.name.trim() || row.name;
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (input.secret !== undefined) {
    const s = typeof input.secret === 'string' ? input.secret.trim() : '';
    patch.secret = s ? sealValue(ctx.secret, s) : null;
    patch.secretSource = s ? 'provider' : 'none';
  }
  if (input.config) patch.config = mergeConfig(normalizeConfig(row.config), input.config);
  const [updated] = await ctx.db.update(devtoolsIntegrations).set(patch).where(eq(devtoolsIntegrations.id, id)).returning();
  return updated!;
}

/** New URL token; also a new secret when Opsvorn generated the current one. */
export async function rotateIntegration(ctx: Ctx, id: string): Promise<{ row: IntegrationRow; token: string; secret: string | null }> {
  const row = await loadIntegration(ctx, id);
  const { token, prefix, hash } = generateToken();
  const secret = row.secretSource === 'opsvorn' ? generateSecret() : null;
  const patch: Partial<typeof devtoolsIntegrations.$inferInsert> = { tokenHash: hash, tokenPrefix: prefix, updatedAt: new Date() };
  if (secret) patch.secret = sealValue(ctx.secret, secret);
  const [updated] = await ctx.db.update(devtoolsIntegrations).set(patch).where(eq(devtoolsIntegrations.id, id)).returning();
  return { row: updated!, token, secret };
}

export async function deleteIntegration(ctx: Ctx, id: string): Promise<void> {
  await loadIntegration(ctx, id);
  await ctx.db.delete(devtoolsIntegrations).where(eq(devtoolsIntegrations.id, id));
}

export async function findByToken(ctx: Ctx, provider: string, token: string): Promise<IntegrationRow | null> {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 100) return null;
  const [row] = await ctx.db.select().from(devtoolsIntegrations).where(eq(devtoolsIntegrations.tokenHash, sha256(token)));
  if (!row) return null;
  // The provider segment must match so a URL pasted into the wrong tool fails loudly.
  return row.provider === provider ? row : null;
}

/** Claims a delivery id; false when it was already processed within the TTL. */
export async function claimDeliveryId(ctx: Ctx, integrationId: string, deliveryId: string, now = Date.now()): Promise<boolean> {
  const inserted = await ctx.db.insert(devtoolsDeliveryIds).values({ integrationId, deliveryId, receivedAt: new Date(now) }).onConflictDoNothing().returning();
  if (inserted.length) return true;
  // An expired claim is renewed and treated as new.
  const renewed = await ctx.db
    .update(devtoolsDeliveryIds)
    .set({ receivedAt: new Date(now) })
    .where(and(eq(devtoolsDeliveryIds.integrationId, integrationId), eq(devtoolsDeliveryIds.deliveryId, deliveryId), lt(devtoolsDeliveryIds.receivedAt, new Date(now - DELIVERY_ID_TTL_MS))))
    .returning();
  return renewed.length > 0;
}

export async function releaseDeliveryId(ctx: Ctx, integrationId: string, deliveryId: string): Promise<void> {
  await ctx.db.delete(devtoolsDeliveryIds).where(and(eq(devtoolsDeliveryIds.integrationId, integrationId), eq(devtoolsDeliveryIds.deliveryId, deliveryId)));
}

export interface DeliveryRecord {
  event: string;
  deliveryId: string | null;
  outcome: DeliveryOutcome;
  reason: string | null;
  status: number;
  durationMs: number;
  bytes: number;
  produced: DevtoolsProduced;
}

const COUNTER: Record<DeliveryOutcome, keyof typeof devtoolsIntegrations.$inferSelect | null> = {
  accepted: 'acceptedCount',
  ignored: 'ignoredCount',
  rejected: 'rejectedCount',
  duplicate: 'duplicateCount',
  error: null,
};

export async function recordDelivery(ctx: Ctx, integrationId: string, d: DeliveryRecord, now = Date.now()): Promise<void> {
  await ctx.db.insert(devtoolsDeliveries).values({ integrationId, receivedAt: new Date(now), ...d, reason: d.reason?.slice(0, 500) ?? null });
  const patch: Record<string, unknown> = { lastReceivedAt: new Date(now) };
  const counter = COUNTER[d.outcome];
  if (counter === 'acceptedCount') patch.acceptedCount = sql`${devtoolsIntegrations.acceptedCount} + 1`;
  if (counter === 'ignoredCount') patch.ignoredCount = sql`${devtoolsIntegrations.ignoredCount} + 1`;
  if (counter === 'rejectedCount') patch.rejectedCount = sql`${devtoolsIntegrations.rejectedCount} + 1`;
  if (counter === 'duplicateCount') patch.duplicateCount = sql`${devtoolsIntegrations.duplicateCount} + 1`;
  if (d.outcome === 'rejected' || d.outcome === 'error') {
    patch.lastError = (d.reason ?? d.outcome).slice(0, 500);
    patch.lastErrorAt = new Date(now);
  }
  await ctx.db.update(devtoolsIntegrations).set(patch).where(eq(devtoolsIntegrations.id, integrationId));
}

export async function listDeliveries(ctx: Ctx, integrationId: string, limit = 50): Promise<DevtoolsDelivery[]> {
  const rows = await ctx.db
    .select()
    .from(devtoolsDeliveries)
    .where(eq(devtoolsDeliveries.integrationId, integrationId))
    .orderBy(desc(devtoolsDeliveries.id))
    .limit(Math.min(Math.max(limit, 1), MAX_DELIVERIES));
  return rows.map((r) => ({
    id: r.id,
    receivedAt: r.receivedAt.toISOString(),
    event: r.event,
    deliveryId: r.deliveryId,
    outcome: r.outcome as DeliveryOutcome,
    reason: r.reason,
    status: r.status,
    durationMs: r.durationMs,
    bytes: r.bytes,
    produced: r.produced,
  }));
}

/** Keeps the newest deliveries per integration and forgets expired delivery ids. */
export async function trimDeliveries(ctx: Ctx, now = Date.now()): Promise<void> {
  await ctx.db.execute(sql`
    DELETE FROM devtools_deliveries d
    USING (
      SELECT id FROM (
        SELECT id, row_number() OVER (PARTITION BY integration_id ORDER BY id DESC) AS rn FROM devtools_deliveries
      ) ranked WHERE rn > ${MAX_DELIVERIES}
    ) old
    WHERE d.id = old.id`);
  await ctx.db.delete(devtoolsDeliveryIds).where(lt(devtoolsDeliveryIds.receivedAt, new Date(now - DELIVERY_ID_TTL_MS)));
}
