// LLM Observability settings (content capture, size limit, redaction, disabled checks), cached briefly
// because ingest reads them for every batch that contains LLM spans.
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { DEFAULT_LLM_SETTINGS, LLM_CONTENT_BYTES_LIMITS, LLM_FLAGS, type LlmFlag, type LlmSettings } from '../../shared/llm';

const KEY = 'llm.settings';
const TTL_MS = 30_000;

const cache = new WeakMap<object, { value: LlmSettings; at: number }>();

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Fills in defaults and clamps stored or submitted values. */
export function normalizeLlmSettings(v: unknown): LlmSettings {
  const o = isObj(v) ? v : {};
  const d = DEFAULT_LLM_SETTINGS;
  const bytes = Number(o.maxContentBytes);
  const [minBytes, maxBytes] = LLM_CONTENT_BYTES_LIMITS;
  const expensive = o.expensiveUsd === null || o.expensiveUsd === undefined ? null : Number(o.expensiveUsd);
  return {
    captureContent: typeof o.captureContent === 'boolean' ? o.captureContent : d.captureContent,
    maxContentBytes: Number.isFinite(bytes) ? Math.min(maxBytes, Math.max(minBytes, Math.round(bytes))) : d.maxContentBytes,
    redactionMode: o.redactionMode === 'flag' || o.redactionMode === 'redact_secrets' || o.redactionMode === 'redact_all' ? o.redactionMode : d.redactionMode,
    disabledChecks: Array.isArray(o.disabledChecks)
      ? [...new Set(o.disabledChecks.filter((f): f is LlmFlag => (LLM_FLAGS as readonly unknown[]).includes(f)))]
      : [...d.disabledChecks],
    expensiveUsd: expensive !== null && Number.isFinite(expensive) && expensive > 0 ? expensive : null,
  };
}

export async function getLlmSettings(ctx: Pick<Ctx, 'db'>): Promise<LlmSettings> {
  const hit = cache.get(ctx.db);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = normalizeLlmSettings(await getSetting<unknown>(ctx.db, KEY, null));
  cache.set(ctx.db, { value, at: Date.now() });
  return value;
}

export async function saveLlmSettings(ctx: Pick<Ctx, 'db'>, input: unknown): Promise<LlmSettings> {
  const value = normalizeLlmSettings(input);
  await setSetting(ctx.db, KEY, value);
  cache.set(ctx.db, { value, at: Date.now() });
  return value;
}
