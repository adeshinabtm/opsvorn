// Model prices (USD per million tokens): editable defaults seeded once, custom rows, matching and cost.
//
// Matching is case-insensitive against the normalized model. A pattern without `*` matches the exact
// model or a dated snapshot of it ("gpt-4o" matches "gpt-4o-2024-08-06" but not "gpt-4o-mini"); `*`
// is a wildcard. The winner is decided by priority, then provider-specific over any provider, exact
// over snapshot over wildcard, the longer pattern, custom over default and finally the newest row.
import { eq, sql } from 'drizzle-orm';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { pgErrorCode } from '../../db/client';
import { llmModelPrices } from '../../db/schema';
import type { LlmModelPrice, LlmModelPriceInput, LlmPriceMatch } from '../../shared/llm';
import { normalizeModel, normalizeProvider } from './names';

const SEED_KEY = 'llm.prices.seed';
const SEED_VERSION = 1;
const TTL_MS = 30_000;
const NOTE = 'editable default — verify against provider pricing';
const SNAPSHOT = /^(?:-(?:\d{2,8}|v\d{1,2}|latest|preview|exp|experimental))+$/;

type Seed = [pattern: string, input: number, output: number, cachedInput?: number | null, cacheWrite?: number | null, notes?: string];

/** Public list prices at the time of writing; every row is editable and can be restored. */
export const DEFAULT_PRICES: Seed[] = [
  // OpenAI
  ['gpt-5', 1.25, 10, 0.125],
  ['gpt-5-mini', 0.25, 2, 0.025],
  ['gpt-5-nano', 0.05, 0.4, 0.005],
  ['gpt-4.1', 2, 8, 0.5],
  ['gpt-4.1-mini', 0.4, 1.6, 0.1],
  ['gpt-4.1-nano', 0.1, 0.4, 0.025],
  ['gpt-4o', 2.5, 10, 1.25],
  ['gpt-4o-mini', 0.15, 0.6, 0.075],
  ['gpt-4-turbo', 10, 30],
  ['gpt-4', 30, 60],
  ['gpt-3.5-turbo', 0.5, 1.5],
  ['o1', 15, 60, 7.5],
  ['o1-mini', 1.1, 4.4, 0.55],
  ['o3', 2, 8, 0.5],
  ['o3-mini', 1.1, 4.4, 0.55],
  ['o4-mini', 1.1, 4.4, 0.275],
  ['text-embedding-3-small', 0.02, 0],
  ['text-embedding-3-large', 0.13, 0],
  ['text-embedding-ada-002', 0.1, 0],
  // Anthropic (cache writes at the 5-minute rate)
  ['claude-opus-4-5', 5, 25, 0.5, 6.25],
  ['claude-opus-4-1', 15, 75, 1.5, 18.75],
  ['claude-opus-4', 15, 75, 1.5, 18.75],
  ['claude-sonnet-4-5', 3, 15, 0.3, 3.75, '≤200k-token prompts'],
  ['claude-sonnet-4', 3, 15, 0.3, 3.75, '≤200k-token prompts'],
  ['claude-haiku-4-5', 1, 5, 0.1, 1.25],
  ['claude-3-7-sonnet', 3, 15, 0.3, 3.75],
  ['claude-3-5-sonnet', 3, 15, 0.3, 3.75],
  ['claude-3-5-haiku', 0.8, 4, 0.08, 1],
  ['claude-3-opus', 15, 75, 1.5, 18.75],
  ['claude-3-haiku', 0.25, 1.25, 0.03, 0.3],
  // Google
  ['gemini-2.5-pro', 1.25, 10, 0.125, null, '≤200k-token prompts'],
  ['gemini-2.5-flash', 0.3, 2.5, 0.03],
  ['gemini-2.5-flash-lite', 0.1, 0.4, 0.01],
  ['gemini-2.0-flash', 0.1, 0.4, 0.025],
  ['gemini-2.0-flash-lite', 0.075, 0.3],
  ['gemini-1.5-pro', 1.25, 5, null, null, '≤128k-token prompts'],
  ['gemini-1.5-flash', 0.075, 0.3, null, null, '≤128k-token prompts'],
  ['gemini-embedding-001', 0.15, 0],
  // Mistral
  ['mistral-large', 2, 6],
  ['mistral-medium', 0.4, 2],
  ['mistral-small', 0.1, 0.3],
  ['codestral', 0.3, 0.9],
  ['mistral-embed', 0.1, 0],
  // DeepSeek
  ['deepseek-chat', 0.27, 1.1, 0.07],
  ['deepseek-reasoner', 0.55, 2.19, 0.14],
  // xAI
  ['grok-4', 3, 15, 0.75],
  ['grok-3', 3, 15, 0.75],
  ['grok-3-mini', 0.3, 0.5, 0.075],
  // Cohere
  ['command-r-plus', 2.5, 10],
  ['command-r', 0.15, 0.6],
  ['embed-english-v3.0', 0.1, 0],
  // Open models (Together AI serverless list prices)
  ['llama-3.3-70b-instruct-turbo', 0.88, 0.88],
  ['meta-llama-3.1-8b-instruct-turbo', 0.18, 0.18],
];

type Row = typeof llmModelPrices.$inferSelect;

export function toPrice(r: Row): LlmModelPrice {
  return {
    id: r.id,
    provider: r.provider || null,
    pattern: r.pattern,
    priority: r.priority,
    inputPerMtok: r.inputPerMtok,
    outputPerMtok: r.outputPerMtok,
    cachedInputPerMtok: r.cachedInputPerMtok,
    cacheWritePerMtok: r.cacheWritePerMtok,
    isDefault: r.isDefault,
    notes: r.notes,
    updatedAt: r.updatedAt.getTime(),
  };
}

function seedRows() {
  return DEFAULT_PRICES.map(([pattern, input, output, cached = null, write = null, notes]) => ({
    provider: '',
    pattern,
    priority: 0,
    inputPerMtok: input,
    outputPerMtok: output,
    cachedInputPerMtok: cached,
    cacheWritePerMtok: write,
    isDefault: true,
    notes: notes ? `${notes}; ${NOTE}` : NOTE,
  }));
}

// ------------------------------------------------------------------------------------------ matching

interface Compiled {
  price: LlmModelPrice;
  provider: string;
  pattern: string;
  glob: RegExp | null;
  literal: number;
}

/** How a pattern fits a model; higher is more specific. */
const NONE = 0;
const GLOB = 1;
const SNAPSHOT_FIT = 2;
const EXACT = 3;

function compile(price: LlmModelPrice): Compiled {
  const pattern = price.pattern.toLowerCase();
  const glob = pattern.includes('*')
    ? new RegExp(
        `^${pattern
          .split('*')
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`,
      )
    : null;
  return { price, provider: price.provider ?? '', pattern, glob, literal: pattern.replace(/\*/g, '').length };
}

function fit(c: Compiled, model: string): number {
  if (c.glob) return c.glob.test(model) ? GLOB : NONE;
  if (model === c.pattern) return EXACT;
  if (model.startsWith(c.pattern) && SNAPSHOT.test(model.slice(c.pattern.length))) return SNAPSHOT_FIT;
  return NONE;
}

export class PriceBook {
  private readonly compiled: Compiled[];
  private readonly memo = new Map<string, { best: LlmModelPrice | null; custom: LlmModelPrice | null }>();

  constructor(readonly prices: LlmModelPrice[]) {
    this.compiled = prices.map(compile);
  }

  private lookup(model: string, provider: string | null): { best: LlmModelPrice | null; custom: LlmModelPrice | null } {
    const key = `${provider ?? ''}\u0000${model}`;
    const hit = this.memo.get(key);
    if (hit) return hit;
    const ranked: Array<{ c: Compiled; f: number }> = [];
    for (const c of this.compiled) {
      if (c.provider && c.provider !== provider) continue;
      const f = fit(c, model);
      if (f !== NONE) ranked.push({ c, f });
    }
    ranked.sort(
      (a, b) =>
        b.c.price.priority - a.c.price.priority ||
        Number(Boolean(b.c.provider)) - Number(Boolean(a.c.provider)) ||
        b.f - a.f ||
        b.c.literal - a.c.literal ||
        Number(a.c.price.isDefault) - Number(b.c.price.isDefault) ||
        b.c.price.updatedAt - a.c.price.updatedAt,
    );
    const best = ranked[0]?.c.price ?? null;
    const out = { best, custom: best && !best.isDefault ? best : null };
    if (this.memo.size > 5000) this.memo.clear();
    this.memo.set(key, out);
    return out;
  }

  match(model: string | null, provider: string | null): LlmModelPrice | null {
    const m = normalizeModel(model);
    return m ? this.lookup(m, provider).best : null;
  }

  /**
   * Cost of a call. A custom price wins over a cost reported by the instrumentation, which wins over a
   * default price, so editing a price always takes effect while reported costs beat guesses.
   */
  price(x: {
    model: string | null;
    provider: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    reportedCostUsd: number | null;
  }): { costUsd: number | null; costSource: 'price' | 'reported' | null; priceId: string | null } {
    const best = x.model ? this.lookup(x.model, x.provider).best : null;
    const tokens = x.inputTokens !== null || x.outputTokens !== null;
    if (best && !best.isDefault && tokens) return { costUsd: costOf(best, x), costSource: 'price', priceId: best.id };
    if (x.reportedCostUsd !== null) return { costUsd: x.reportedCostUsd, costSource: 'reported', priceId: null };
    if (best && tokens) return { costUsd: costOf(best, x), costSource: 'price', priceId: best.id };
    return { costUsd: null, costSource: null, priceId: null };
  }
}

export function costOf(
  p: Pick<LlmModelPrice, 'inputPerMtok' | 'outputPerMtok' | 'cachedInputPerMtok' | 'cacheWritePerMtok'>,
  t: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null },
): number {
  const input = t.inputTokens ?? 0;
  const read = t.cacheReadTokens ?? 0;
  const write = t.cacheWriteTokens ?? 0;
  const fresh = Math.max(0, input - read - write);
  return (
    (fresh * p.inputPerMtok +
      read * (p.cachedInputPerMtok ?? p.inputPerMtok) +
      write * (p.cacheWritePerMtok ?? p.inputPerMtok) +
      (t.outputTokens ?? 0) * p.outputPerMtok) /
    1e6
  );
}

// ------------------------------------------------------------------------------------------ storage

const books = new WeakMap<object, { book: PriceBook; at: number }>();
const seeded = new WeakSet<object>();

async function ensureSeeded(ctx: Pick<Ctx, 'db'>): Promise<void> {
  if (seeded.has(ctx.db)) return;
  const version = await getSetting<number>(ctx.db, SEED_KEY, 0);
  if (version < SEED_VERSION) {
    await ctx.db.insert(llmModelPrices).values(seedRows()).onConflictDoNothing();
    await setSetting(ctx.db, SEED_KEY, SEED_VERSION);
  }
  seeded.add(ctx.db);
}

export async function getPriceBook(ctx: Pick<Ctx, 'db'>): Promise<PriceBook> {
  const hit = books.get(ctx.db);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.book;
  await ensureSeeded(ctx);
  const rows = await ctx.db.select().from(llmModelPrices);
  const book = new PriceBook(rows.map(toPrice));
  books.set(ctx.db, { book, at: Date.now() });
  return book;
}

export function invalidatePrices(ctx: Pick<Ctx, 'db'>): void {
  books.delete(ctx.db);
}

export async function listPrices(ctx: Pick<Ctx, 'db'>): Promise<LlmModelPrice[]> {
  invalidatePrices(ctx);
  const book = await getPriceBook(ctx);
  return [...book.prices].sort((a, b) => (a.provider ?? '').localeCompare(b.provider ?? '') || a.pattern.localeCompare(b.pattern));
}

export function normalizePriceInput(input: LlmModelPriceInput): LlmModelPriceInput {
  return {
    provider: normalizeProvider(input.provider),
    pattern: input.pattern.trim().toLowerCase(),
    priority: Math.round(input.priority),
    inputPerMtok: input.inputPerMtok,
    outputPerMtok: input.outputPerMtok,
    cachedInputPerMtok: input.cachedInputPerMtok,
    cacheWritePerMtok: input.cacheWritePerMtok,
    notes: input.notes.trim(),
  };
}

function values(input: LlmModelPriceInput) {
  const v = normalizePriceInput(input);
  return { ...v, provider: v.provider ?? '', isDefault: false, updatedAt: new Date() };
}

/** Returns null when a price for the same provider and pattern exists. */
export async function createPrice(ctx: Pick<Ctx, 'db'>, input: LlmModelPriceInput): Promise<LlmModelPrice | null> {
  await ensureSeeded(ctx);
  const [row] = await ctx.db.insert(llmModelPrices).values(values(input)).onConflictDoNothing().returning();
  invalidatePrices(ctx);
  return row ? toPrice(row) : null;
}

/** Editing a default turns it into a custom price (restore defaults brings the default back). */
export async function updatePrice(ctx: Pick<Ctx, 'db'>, id: string, input: LlmModelPriceInput): Promise<LlmModelPrice | null | 'conflict'> {
  try {
    const [row] = await ctx.db.update(llmModelPrices).set(values(input)).where(eq(llmModelPrices.id, id)).returning();
    invalidatePrices(ctx);
    return row ? toPrice(row) : null;
  } catch (err) {
    if (pgErrorCode(err) === '23505') return 'conflict';
    throw err;
  }
}

export async function deletePrice(ctx: Pick<Ctx, 'db'>, id: string): Promise<boolean> {
  const rows = await ctx.db.delete(llmModelPrices).where(eq(llmModelPrices.id, id)).returning({ id: llmModelPrices.id });
  invalidatePrices(ctx);
  return rows.length > 0;
}

/** Re-inserts deleted defaults and resets edited ones; other custom prices are kept. */
export async function restoreDefaultPrices(ctx: Pick<Ctx, 'db'>): Promise<number> {
  const rows = await ctx.db
    .insert(llmModelPrices)
    .values(seedRows())
    .onConflictDoUpdate({
      target: [llmModelPrices.provider, llmModelPrices.pattern],
      set: {
        priority: sql`excluded.priority`,
        inputPerMtok: sql`excluded.input_per_mtok`,
        outputPerMtok: sql`excluded.output_per_mtok`,
        cachedInputPerMtok: sql`excluded.cached_input_per_mtok`,
        cacheWritePerMtok: sql`excluded.cache_write_per_mtok`,
        isDefault: sql`true`,
        notes: sql`excluded.notes`,
        updatedAt: sql`now()`,
      },
    })
    .returning({ id: llmModelPrices.id });
  await setSetting(ctx.db, SEED_KEY, SEED_VERSION);
  seeded.add(ctx.db);
  invalidatePrices(ctx);
  return rows.length;
}

export async function matchPrice(ctx: Pick<Ctx, 'db'>, model: string, provider: string | null): Promise<LlmPriceMatch> {
  const book = await getPriceBook(ctx);
  const normalized = normalizeModel(model) ?? '';
  return { model, normalized, price: book.match(normalized, normalizeProvider(provider)) };
}
