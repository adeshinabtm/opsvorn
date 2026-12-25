// Assistant settings (one JSON document) and the bring-your-own-model provider connections.
import { asc, eq } from 'drizzle-orm';
import { aiProviders } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { badRequest, notFound } from '../lib/util';
import {
  AI_FEATURES,
  AUTO_INVESTIGATE,
  DEFAULT_AI_SETTINGS,
  DEMO_PROVIDER_ID,
  type AiFeature,
  type AiProviderInfo,
  type AiProviderKind,
  type AiProviderOptions,
  type AiProviderRef,
  type AiSettings,
} from '../shared/assistant';
import { openValue, sealValue } from '../telemetry/intake/secrets';

export const SETTINGS_KEY = 'ai.settings';

export const DEMO_REF: AiProviderRef = { id: DEMO_PROVIDER_ID, name: 'Opsvorn built-in model', kind: 'demo', model: 'opsvorn-demo-1' };

export const DEFAULT_BASE_URL: Record<'openai' | 'anthropic', string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
};

export type ProviderRow = typeof aiProviders.$inferSelect;

/** A provider ready to call: the key is decrypted. */
export interface ResolvedProvider {
  ref: AiProviderRef;
  kind: AiProviderKind;
  baseUrl: string;
  apiKey: string;
  options: AiProviderOptions;
  /** Data leaves Opsvorn (anything but the built-in model). */
  external: boolean;
}

export const DEMO_PROVIDER: ResolvedProvider = { ref: DEMO_REF, kind: 'demo', baseUrl: '', apiKey: '', options: {}, external: false };

const clampNum = (v: unknown, min: number, max: number, def: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
};

function normalizeSettings(raw: Partial<AiSettings> | null | undefined): AiSettings {
  const s = { ...DEFAULT_AI_SETTINGS, ...(raw ?? {}) };
  const features = { ...DEFAULT_AI_SETTINGS.features };
  for (const f of AI_FEATURES) {
    const v = (raw?.features as Record<string, unknown> | undefined)?.[f];
    features[f] = typeof v === 'string' && v ? v : null;
  }
  return {
    enabled: Boolean(s.enabled),
    features,
    redact: Boolean(s.redact),
    maxSteps: clampNum(s.maxSteps, 1, 12, DEFAULT_AI_SETTINGS.maxSteps),
    dailyTokenLimit: s.dailyTokenLimit === null || s.dailyTokenLimit === undefined ? null : clampNum(s.dailyTokenLimit, 1000, 1_000_000_000, 1_000_000),
    instructions: String(s.instructions ?? '').slice(0, 4000),
    autoInvestigate: (AUTO_INVESTIGATE as readonly string[]).includes(s.autoInvestigate) ? s.autoInvestigate : 'off',
    mcpEnabled: Boolean(s.mcpEnabled),
    mcpWrites: Boolean(s.mcpWrites),
  };
}

export async function getAiSettings(ctx: Pick<Ctx, 'db'>): Promise<AiSettings> {
  return normalizeSettings(await getSetting<Partial<AiSettings> | null>(ctx.db, SETTINGS_KEY, null));
}

export type AiSettingsPatch = Omit<Partial<AiSettings>, 'features'> & { features?: Partial<Record<AiFeature, string | null>> };

export async function saveAiSettings(ctx: Ctx, patch: AiSettingsPatch): Promise<AiSettings> {
  const current = await getAiSettings(ctx);
  const next = normalizeSettings({ ...current, ...patch, features: { ...current.features, ...(patch.features ?? {}) } });
  for (const f of AI_FEATURES) {
    const id = next.features[f];
    if (id && id !== DEMO_PROVIDER_ID && !(await findProvider(ctx, id))) throw badRequest(`Unknown provider for ${f}`);
  }
  await setSetting(ctx.db, SETTINGS_KEY, next);
  return next;
}

// ------------------------------------------------------------------------------------------ providers

function maskKey(key: string): string {
  if (!key) return '';
  return key.length <= 8 ? '••••' : `${key.slice(0, 3)}••••${key.slice(-4)}`;
}

function openKey(ctx: Pick<Ctx, 'secret'>, stored: string): string {
  if (!stored) return '';
  try {
    return openValue(ctx.secret, stored);
  } catch {
    return '';
  }
}

function optionsOf(raw: Record<string, unknown> | null | undefined): AiProviderOptions {
  const o = raw ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    temperature: num(o.temperature),
    maxTokens: num(o.maxTokens),
    apiVersion: typeof o.apiVersion === 'string' && o.apiVersion ? o.apiVersion : null,
    timeoutMs: num(o.timeoutMs),
    inputPerMtok: num(o.inputPerMtok),
    outputPerMtok: num(o.outputPerMtok),
  };
}

export function providerInfo(ctx: Pick<Ctx, 'secret'>, row: ProviderRow): AiProviderInfo {
  const key = openKey(ctx, row.apiKey);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as AiProviderKind,
    baseUrl: row.baseUrl,
    model: row.model,
    apiKey: maskKey(key),
    hasKey: Boolean(key),
    options: optionsOf(row.options),
    enabled: row.enabled,
    isDefault: row.isDefault,
    external: true,
    lastUsedAt: row.lastUsedAt?.getTime() ?? null,
    lastError: row.lastError,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

export function resolveRow(ctx: Pick<Ctx, 'secret'>, row: ProviderRow): ResolvedProvider {
  return {
    ref: { id: row.id, name: row.name, kind: row.kind as AiProviderKind, model: row.model },
    kind: row.kind as AiProviderKind,
    baseUrl: (row.baseUrl || DEFAULT_BASE_URL[row.kind as 'openai' | 'anthropic'] || '').replace(/\/+$/, ''),
    apiKey: openKey(ctx, row.apiKey),
    options: optionsOf(row.options),
    external: true,
  };
}

/** A provider from an unsaved form (the "Test" button); a missing key falls back to the stored one. */
export function draftProvider(ctx: Pick<Ctx, 'secret'>, input: ProviderInput, stored?: ProviderRow): ResolvedProvider {
  const kind = input.kind;
  return {
    ref: { id: stored?.id ?? 'draft', name: input.name.trim() || 'Draft provider', kind, model: input.model.trim() },
    kind,
    baseUrl: (checkBaseUrl(input.baseUrl ?? '') || DEFAULT_BASE_URL[kind]).replace(/\/+$/, ''),
    apiKey: input.apiKey === undefined ? (stored ? openKey(ctx, stored.apiKey) : '') : (input.apiKey ?? '').trim(),
    options: optionsOf({ ...(stored?.options ?? {}), ...(input.options ?? {}) } as Record<string, unknown>),
    external: true,
  };
}

export async function findProvider(ctx: Pick<Ctx, 'db'>, id: string): Promise<ProviderRow | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  const [row] = await ctx.db.select().from(aiProviders).where(eq(aiProviders.id, id));
  return row;
}

export async function listProviderRows(ctx: Pick<Ctx, 'db'>): Promise<ProviderRow[]> {
  return ctx.db.select().from(aiProviders).orderBy(asc(aiProviders.createdAt));
}

export interface ProviderInput {
  name: string;
  kind: 'openai' | 'anthropic';
  baseUrl?: string | null;
  model: string;
  /** undefined keeps the stored key, '' or null clears it. */
  apiKey?: string | null;
  options?: AiProviderOptions;
  enabled?: boolean;
  isDefault?: boolean;
}

function checkBaseUrl(url: string): string {
  const u = url.trim().replace(/\/+$/, '');
  if (!u) return '';
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    throw badRequest('Base URL must be an http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw badRequest('Base URL must be an http(s) URL');
  return u;
}

async function clearDefault(ctx: Pick<Ctx, 'db'>, except: string): Promise<void> {
  const rows = await listProviderRows(ctx);
  for (const r of rows) if (r.isDefault && r.id !== except) await ctx.db.update(aiProviders).set({ isDefault: false }).where(eq(aiProviders.id, r.id));
}

export async function createProvider(ctx: Ctx, input: ProviderInput, userId: string | null): Promise<ProviderRow> {
  const existing = await listProviderRows(ctx);
  const isDefault = input.isDefault ?? !existing.some((r) => r.isDefault);
  const [row] = await ctx.db
    .insert(aiProviders)
    .values({
      name: input.name.trim(),
      kind: input.kind,
      baseUrl: checkBaseUrl(input.baseUrl ?? ''),
      model: input.model.trim(),
      apiKey: input.apiKey ? sealValue(ctx.secret, input.apiKey.trim()) : '',
      options: { ...(input.options ?? {}) } as Record<string, unknown>,
      enabled: input.enabled ?? true,
      isDefault,
      createdBy: userId,
    })
    .returning();
  if (isDefault) await clearDefault(ctx, row!.id);
  return row!;
}

export async function updateProvider(ctx: Ctx, id: string, input: Partial<ProviderInput>): Promise<ProviderRow> {
  const row = await findProvider(ctx, id);
  if (!row) throw notFound('Provider');
  const set: Partial<typeof aiProviders.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name.trim();
  if (input.kind !== undefined) set.kind = input.kind;
  if (input.baseUrl !== undefined) set.baseUrl = checkBaseUrl(input.baseUrl ?? '');
  if (input.model !== undefined) set.model = input.model.trim();
  if (input.apiKey !== undefined) set.apiKey = input.apiKey ? sealValue(ctx.secret, input.apiKey.trim()) : '';
  if (input.options !== undefined) set.options = { ...(row.options ?? {}), ...input.options } as Record<string, unknown>;
  if (input.enabled !== undefined) set.enabled = input.enabled;
  if (input.isDefault !== undefined) set.isDefault = input.isDefault;
  if (input.apiKey !== undefined || input.baseUrl !== undefined || input.model !== undefined) set.lastError = null;
  const [next] = await ctx.db.update(aiProviders).set(set).where(eq(aiProviders.id, id)).returning();
  if (input.isDefault) await clearDefault(ctx, id);
  return next!;
}

export async function deleteProvider(ctx: Ctx, id: string): Promise<void> {
  const row = await findProvider(ctx, id);
  if (!row) throw notFound('Provider');
  await ctx.db.delete(aiProviders).where(eq(aiProviders.id, id));
  const settings = await getAiSettings(ctx);
  const features = { ...settings.features };
  let changed = false;
  for (const f of AI_FEATURES) {
    if (features[f] === id) {
      features[f] = null;
      changed = true;
    }
  }
  if (changed) await setSetting(ctx.db, SETTINGS_KEY, { ...settings, features });
}

export async function markProviderUsed(ctx: Pick<Ctx, 'db'>, ref: AiProviderRef, error: string | null): Promise<void> {
  if (ref.kind === 'demo') return;
  await ctx.db
    .update(aiProviders)
    .set({ lastUsedAt: new Date(), lastError: error ? error.slice(0, 500) : null })
    .where(eq(aiProviders.id, ref.id))
    .catch(() => undefined);
}

/**
 * Provider for a feature: an explicit override, the feature's provider, the default provider, the
 * oldest enabled provider, else the built-in model. Disabled providers are skipped.
 */
export async function resolveProvider(ctx: Pick<Ctx, 'db' | 'secret'>, feature: AiFeature, overrideId?: string | null, settings?: AiSettings): Promise<ResolvedProvider> {
  if (overrideId === DEMO_PROVIDER_ID) return DEMO_PROVIDER;
  if (overrideId) {
    const row = await findProvider(ctx, overrideId);
    if (!row) throw notFound('Provider');
    return resolveRow(ctx, row);
  }
  const s = settings ?? (await getAiSettings(ctx));
  const wanted = s.features[feature];
  if (wanted === DEMO_PROVIDER_ID) return DEMO_PROVIDER;
  const rows = (await listProviderRows(ctx)).filter((r) => r.enabled);
  const row = (wanted && rows.find((r) => r.id === wanted)) || rows.find((r) => r.isDefault) || rows[0];
  return row ? resolveRow(ctx, row) : DEMO_PROVIDER;
}
