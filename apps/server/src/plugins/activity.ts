// What plugins did: their log lines (batched into plugin_logs) and per-contribution usage counters
// (summed per hour into plugin_usage across server instances).
import os from 'node:os';
import { inArray, sql } from 'drizzle-orm';
import { pluginLogs, plugins, pluginUsage } from '../db/schema';
import type { Ctx } from '../engine/context';

export type PluginLogLevel = 'debug' | 'info' | 'warn' | 'error';

const FLUSH_MS = 1000;
const MAX_BUFFERED_LOGS = 2000;
const MAX_MESSAGE = 2000;
const INSTANCE = `${os.hostname()}:${process.pid}`;

interface Counter {
  pluginId: string;
  contribution: string;
  hour: Date;
  calls: number;
  errors: number;
  totalMs: number;
}

const hourOf = (t: number) => new Date(Math.floor(t / 3_600_000) * 3_600_000);

function clipAttrs(attrs: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!attrs || typeof attrs !== 'object') return null;
  try {
    const text = JSON.stringify(attrs);
    if (text === '{}') return null;
    return text.length <= 4000 ? (JSON.parse(text) as Record<string, unknown>) : { truncated: text.slice(0, 4000) };
  } catch {
    return null;
  }
}

export class PluginActivity {
  private logs: Array<typeof pluginLogs.$inferInsert> = [];
  private usage = new Map<string, Counter>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly ctx: Ctx) {}

  log(pluginId: string, level: PluginLogLevel, message: string, attrs?: Record<string, unknown>): void {
    if (this.closed) return;
    if (this.logs.length >= MAX_BUFFERED_LOGS) this.logs.shift();
    this.logs.push({ pluginId, level, message: String(message).slice(0, MAX_MESSAGE), attrs: clipAttrs(attrs), instance: INSTANCE, createdAt: new Date() });
    this.schedule();
  }

  /** Counts one call of a contribution ("check:json-field"). */
  record(pluginId: string, contribution: string, ms: number, ok: boolean): void {
    if (this.closed) return;
    const hour = hourOf(Date.now());
    const key = `${pluginId}\0${contribution}\0${hour.getTime()}`;
    const c = this.usage.get(key) ?? { pluginId, contribution, hour, calls: 0, errors: 0, totalMs: 0 };
    c.calls++;
    if (!ok) c.errors++;
    c.totalMs += Math.max(0, ms);
    this.usage.set(key, c);
    this.schedule();
  }

  /** Drops buffered activity of an uninstalled plugin. */
  forget(pluginId: string): void {
    this.logs = this.logs.filter((l) => l.pluginId !== pluginId);
    for (const [k, c] of this.usage) if (c.pluginId === pluginId) this.usage.delete(k);
  }

  private schedule(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch((err) => this.ctx.log.warn(`Could not save plugin activity: ${(err as Error).message}`));
    }, FLUSH_MS);
    this.timer.unref();
  }

  /** Writes buffered logs and usage now. */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing;
    if (!this.logs.length && !this.usage.size) return;
    const logs = this.logs;
    const usage = [...this.usage.values()];
    this.logs = [];
    this.usage.clear();
    this.flushing = this.write(logs, usage).finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  private async write(logs: Array<typeof pluginLogs.$inferInsert>, usage: Counter[]): Promise<void> {
    const ids = [...new Set([...logs.map((l) => l.pluginId), ...usage.map((u) => u.pluginId)])];
    if (!ids.length) return;
    // Rows of a plugin uninstalled meanwhile would violate the foreign key.
    const present = new Set((await this.ctx.db.select({ id: plugins.id }).from(plugins).where(inArray(plugins.id, ids))).map((r) => r.id));
    const keep = logs.filter((l) => present.has(l.pluginId));
    for (let i = 0; i < keep.length; i += 500) await this.ctx.db.insert(pluginLogs).values(keep.slice(i, i + 500));
    for (const u of usage) {
      if (!present.has(u.pluginId)) continue;
      await this.ctx.db
        .insert(pluginUsage)
        .values(u)
        .onConflictDoUpdate({
          target: [pluginUsage.pluginId, pluginUsage.contribution, pluginUsage.hour],
          set: {
            calls: sql`${pluginUsage.calls} + ${u.calls}`,
            errors: sql`${pluginUsage.errors} + ${u.errors}`,
            totalMs: sql`${pluginUsage.totalMs} + ${u.totalMs}`,
          },
        });
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.flush().catch(() => undefined);
    this.closed = true;
  }
}
