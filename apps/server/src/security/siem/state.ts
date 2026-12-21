// Learned state of stateful detection rules. Live evaluation persists it; backtests use a scratch copy.
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { siemRuleState } from '../../db/schema';
import type { Ctx } from '../../engine/context';

export type StateValue = Record<string, unknown>;

export interface RuleStateStore {
  getMany(keys: string[]): Promise<Map<string, StateValue>>;
  /** `at` is the event time the value was last confirmed; pruning goes by it. */
  setMany(entries: { key: string; value: StateValue; at: number }[]): Promise<void>;
  /** Forgets entries (with the given key prefix) last confirmed before `at`. */
  pruneBefore(prefix: string, at: number): Promise<number>;
}

const CHUNK = 500;

export class DbStateStore implements RuleStateStore {
  constructor(
    private ctx: Ctx,
    private ruleId: string,
  ) {}

  async getMany(keys: string[]): Promise<Map<string, StateValue>> {
    const out = new Map<string, StateValue>();
    const unique = [...new Set(keys)];
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const res = await this.ctx.db
        .select({ key: siemRuleState.key, value: siemRuleState.value })
        .from(siemRuleState)
        .where(and(eq(siemRuleState.ruleId, this.ruleId), inArray(siemRuleState.key, chunk)));
      for (const r of res) out.set(r.key, r.value);
    }
    return out;
  }

  async setMany(entries: { key: string; value: StateValue; at: number }[]): Promise<void> {
    const latest = new Map<string, { key: string; value: StateValue; at: number }>();
    for (const e of entries) latest.set(e.key, e);
    const list = [...latest.values()];
    for (let i = 0; i < list.length; i += CHUNK) {
      const chunk = list.slice(i, i + CHUNK);
      await this.ctx.db
        .insert(siemRuleState)
        .values(chunk.map((e) => ({ ruleId: this.ruleId, key: e.key, value: e.value, updatedAt: new Date(e.at) })))
        .onConflictDoUpdate({
          target: [siemRuleState.ruleId, siemRuleState.key],
          set: { value: sql`excluded.value`, updatedAt: sql`excluded.updated_at` },
        });
    }
  }

  async pruneBefore(prefix: string, at: number): Promise<number> {
    const res = await this.ctx.db
      .delete(siemRuleState)
      .where(and(eq(siemRuleState.ruleId, this.ruleId), lt(siemRuleState.updatedAt, new Date(at)), sql`starts_with(${siemRuleState.key}, ${prefix})`))
      .returning({ key: siemRuleState.key });
    return res.length;
  }
}

export class MemoryStateStore implements RuleStateStore {
  readonly entries = new Map<string, { value: StateValue; at: number }>();

  async getMany(keys: string[]): Promise<Map<string, StateValue>> {
    const out = new Map<string, StateValue>();
    for (const k of keys) {
      const e = this.entries.get(k);
      if (e) out.set(k, e.value);
    }
    return out;
  }

  async setMany(entries: { key: string; value: StateValue; at: number }[]): Promise<void> {
    for (const e of entries) this.entries.set(e.key, { value: e.value, at: e.at });
  }

  async pruneBefore(prefix: string, at: number): Promise<number> {
    let n = 0;
    for (const [k, e] of this.entries) {
      if (k.startsWith(prefix) && e.at < at) {
        this.entries.delete(k);
        n++;
      }
    }
    return n;
  }
}

export async function clearRuleState(ctx: Ctx, ruleId: string): Promise<void> {
  await ctx.db.delete(siemRuleState).where(eq(siemRuleState.ruleId, ruleId));
}
