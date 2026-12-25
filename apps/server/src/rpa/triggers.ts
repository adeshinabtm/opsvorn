// Triggers that start bot runs on their own: cron schedules (with business-hours windows), new
// alerts, webhooks (token-authenticated, see api/rpa.ts) and work queue items. The loops in
// rpa/runtime.ts call these on the leader.
import crypto from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import { and, asc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { rows, UUID_RE } from '../api/helpers';
import { rpaBots, rpaQueueItems, rpaRuns, rpaTriggers } from '../db/schema';
import type { Ctx } from '../engine/context';
import { getSetting, setSetting } from '../engine/context';
import { randomToken, sha256 } from '../lib/crypto';
import { errorMessage } from '../lib/util';
import {
  SEVERITY_RANK,
  withDefaultSettings,
  type RpaAlertTriggerConfig,
  type RpaBusinessHours,
  type RpaDefinition,
  type RpaQueueTriggerConfig,
  type RpaScheduleConfig,
  type RpaTriggerType,
  type RpaWebhookConfig,
} from '../shared/rpa';
import { createRun, kick } from './engine';
import { renderText, runJsonPath } from './expr';
import { publishedDefinitions, type BotRecord, type TriggerRecord } from './store';

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const SEVERITIES = ['info', 'warning', 'high', 'critical'] as const;

// ---------------------------------------------------------------- schedules

const minutesOf = (hhmm: string) => {
  const m = HHMM_RE.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};

/** Whether a moment (in the window's timezone) falls inside business hours; windows may wrap midnight. */
export function inBusinessHours(bh: RpaBusinessHours, at: DateTime): boolean {
  const days = bh.days?.length ? bh.days : [1, 2, 3, 4, 5, 6, 7];
  const t = at.hour * 60 + at.minute;
  const start = minutesOf(bh.start);
  const end = minutesOf(bh.end);
  if (start === end) return days.includes(at.weekday);
  if (start < end) return days.includes(at.weekday) && t >= start && t < end;
  const previous = at.weekday === 1 ? 7 : at.weekday - 1;
  return (days.includes(at.weekday) && t >= start) || (days.includes(previous) && t < end);
}

/** The next time a schedule fires after `after`, skipping times outside its business hours. */
export function nextScheduleTime(cfg: Pick<RpaScheduleConfig, 'cron' | 'timezone' | 'businessHours'>, after: Date): Date | null {
  const tz = cfg.timezone || 'UTC';
  let it: ReturnType<typeof CronExpressionParser.parse>;
  try {
    it = CronExpressionParser.parse(cfg.cron, { currentDate: after, tz });
  } catch {
    return null;
  }
  for (let i = 0; i < 20_000; i++) {
    let d: Date;
    try {
      d = it.next().toDate();
    } catch {
      return null;
    }
    if (!cfg.businessHours || inBusinessHours(cfg.businessHours, DateTime.fromJSDate(d, { zone: tz }))) return d;
  }
  return null;
}

/** The next `count` fire times (for previews in the trigger editor). */
export function upcomingTimes(cfg: Pick<RpaScheduleConfig, 'cron' | 'timezone' | 'businessHours'>, count: number, from = new Date()): Date[] {
  const out: Date[] = [];
  let at = from;
  while (out.length < count) {
    const next = nextScheduleTime(cfg, at);
    if (!next) break;
    out.push(next);
    at = next;
  }
  return out;
}

// ---------------------------------------------------------------- config validation

function validInputs(v: unknown, what: string): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what} must be an object`);
  if (JSON.stringify(v).length > 20_000) throw new Error(`${what} are too large`);
  return v as Record<string, unknown>;
}

/** Validates and normalizes a trigger config; throws an Error with a readable message. */
export function normalizeTriggerConfig(type: RpaTriggerType, raw: unknown): Record<string, unknown> {
  const c = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  switch (type) {
    case 'schedule': {
      const cron = String(c.cron ?? '').trim();
      if (!cron) throw new Error('Enter a cron expression');
      if (cron.split(/\s+/).length > 6) throw new Error('A cron expression has five fields (or six with seconds)');
      const timezone = String(c.timezone ?? 'UTC').trim() || 'UTC';
      if (!DateTime.now().setZone(timezone).isValid) throw new Error(`Unknown timezone "${timezone}"`);
      try {
        CronExpressionParser.parse(cron, { tz: timezone });
      } catch (err) {
        throw new Error(`Invalid cron expression: ${errorMessage(err)}`);
      }
      if (cron.split(/\s+/).length === 6 && !/^0+$|^\d+$/.test(cron.split(/\s+/)[0]!)) throw new Error('Schedules run at most once a minute: use a fixed seconds field');
      let businessHours: RpaBusinessHours | null = null;
      if (c.businessHours && typeof c.businessHours === 'object') {
        const bh = c.businessHours as Record<string, unknown>;
        const days = Array.isArray(bh.days) ? [...new Set(bh.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 1 && d <= 7).sort() : [];
        const start = String(bh.start ?? '');
        const end = String(bh.end ?? '');
        if (!HHMM_RE.test(start) || !HHMM_RE.test(end)) throw new Error('Business hours need a start and end time as HH:mm');
        if (!days.length) throw new Error('Choose at least one business day');
        businessHours = { days, start, end };
      }
      const cfg: RpaScheduleConfig = { cron, timezone, businessHours, inputs: validInputs(c.inputs, 'Schedule inputs') };
      if (!nextScheduleTime(cfg, new Date())) throw new Error('This schedule never fires (check the business hours)');
      return cfg as unknown as Record<string, unknown>;
    }
    case 'webhook': {
      const mapping: Record<string, string> = {};
      for (const [k, v] of Object.entries((c.mapping as Record<string, unknown>) ?? {})) {
        if (typeof v !== 'string' || !v.trim()) continue;
        if (v.length > 500) throw new Error(`The JSONPath for "${k}" is too long`);
        mapping[k] = v.trim();
      }
      return { mapping } satisfies RpaWebhookConfig as unknown as Record<string, unknown>;
    }
    case 'alert': {
      const serviceIds = Array.isArray(c.serviceIds) ? [...new Set(c.serviceIds.map(String))].filter((id) => UUID_RE.test(id)) : [];
      const minSeverity = SEVERITIES.includes(c.minSeverity as (typeof SEVERITIES)[number]) ? (c.minSeverity as RpaAlertTriggerConfig['minSeverity']) : 'warning';
      const cooldownMinutes = Math.min(10_080, Math.max(0, Math.round(Number(c.cooldownMinutes ?? 30)) || 0));
      const inputs: Record<string, string> = {};
      for (const [k, v] of Object.entries(validInputs(c.inputs, 'Alert inputs'))) if (v !== undefined && v !== null) inputs[k] = String(v);
      const match = typeof c.match === 'string' && c.match.trim() ? c.match.trim().slice(0, 200) : undefined;
      return { serviceIds, minSeverity, ...(match ? { match } : {}), cooldownMinutes, inputs } satisfies RpaAlertTriggerConfig as unknown as Record<string, unknown>;
    }
    case 'queue': {
      const queueId = String(c.queueId ?? '');
      if (!UUID_RE.test(queueId)) throw new Error('Choose a work queue');
      return { queueId } satisfies RpaQueueTriggerConfig as unknown as Record<string, unknown>;
    }
  }
}

// ---------------------------------------------------------------- schedule loop

/** Starts runs for schedules that are due; missed fire times while Opsvorn was down collapse into one run. */
export async function fireSchedules(ctx: Ctx, now = new Date()): Promise<number> {
  // Enabled schedules without a next time (new, or enabled again) get one first.
  const unset = await ctx.db
    .select()
    .from(rpaTriggers)
    .where(and(eq(rpaTriggers.type, 'schedule'), eq(rpaTriggers.enabled, true), isNull(rpaTriggers.nextRunAt)));
  for (const t of unset) {
    const next = nextScheduleTime(t.config as unknown as RpaScheduleConfig, now);
    await ctx.db
      .update(rpaTriggers)
      .set({ nextRunAt: next, lastError: next ? null : 'This schedule never fires' })
      .where(and(eq(rpaTriggers.id, t.id), isNull(rpaTriggers.nextRunAt)));
  }
  const due = await ctx.db
    .select({ t: rpaTriggers, bot: rpaBots })
    .from(rpaTriggers)
    .innerJoin(rpaBots, eq(rpaBots.id, rpaTriggers.botId))
    .where(and(eq(rpaTriggers.type, 'schedule'), eq(rpaTriggers.enabled, true), lte(rpaTriggers.nextRunAt, now)))
    .orderBy(asc(rpaTriggers.nextRunAt))
    .limit(200);
  let fired = 0;
  for (const { t, bot } of due) {
    const cfg = t.config as unknown as RpaScheduleConfig;
    const next = nextScheduleTime(cfg, now);
    const [claimed] = await ctx.db
      .update(rpaTriggers)
      .set({ nextRunAt: next, updatedAt: now })
      .where(and(eq(rpaTriggers.id, t.id), eq(rpaTriggers.nextRunAt, t.nextRunAt!)))
      .returning({ id: rpaTriggers.id });
    if (!claimed) continue;
    const error = await fire(ctx, t, bot, async () => {
      // A schedule never piles up runs behind a slow or stuck one.
      const [waiting] = await ctx.db
        .select({ id: rpaRuns.id })
        .from(rpaRuns)
        .where(and(eq(rpaRuns.botId, bot.id), eq(rpaRuns.status, 'queued'), sql`${rpaRuns.triggerDetail}->>'triggerId' = ${t.id}`))
        .limit(1);
      if (waiting) throw new Error('Skipped: the previous scheduled run has not started yet');
      await createRun(ctx, {
        bot,
        trigger: 'schedule',
        triggerDetail: { triggerId: t.id, scheduledFor: t.nextRunAt!.toISOString(), cron: cfg.cron, timezone: cfg.timezone },
        inputs: cfg.inputs ?? {},
        noKick: true,
      });
    });
    if (!error) fired++;
  }
  if (fired) kick(ctx);
  return fired;
}

/** Runs `start` for a trigger and records the outcome on it; returns the error, if any. */
async function fire(ctx: Ctx, t: TriggerRecord, bot: BotRecord, start: () => Promise<void>): Promise<string | null> {
  let error: string | null = null;
  if (!bot.enabled) error = 'Skipped: the bot is disabled';
  else if (bot.publishedVersion === null) error = 'Skipped: the bot has no published version';
  else {
    try {
      await start();
    } catch (err) {
      error = errorMessage(err);
    }
  }
  await ctx.db
    .update(rpaTriggers)
    .set({ lastError: error ? error.slice(0, 1000) : null, ...(error ? {} : { lastFiredAt: new Date() }) })
    .where(eq(rpaTriggers.id, t.id));
  return error;
}

// ---------------------------------------------------------------- alert triggers

const CURSOR_KEY = 'rpa_alert_cursor';

export interface AlertRow {
  id: number;
  serviceId: string;
  serviceName: string | null;
  summary: string;
  details: string;
  severity: string;
  source: string;
  dedupKey: string;
  createdAt: Date;
}

/** Whether an alert trigger reacts to an alert (before its cooldown). */
export function alertMatches(cfg: RpaAlertTriggerConfig, botId: string, a: Pick<AlertRow, 'serviceId' | 'severity' | 'summary' | 'dedupKey'>): boolean {
  if (a.dedupKey.startsWith(`rpa:${botId}`)) return false;
  if (cfg.serviceIds?.length && !cfg.serviceIds.includes(a.serviceId)) return false;
  if ((SEVERITY_RANK[a.severity] ?? 0) < (SEVERITY_RANK[cfg.minSeverity] ?? 0)) return false;
  if (cfg.match && !a.summary.toLowerCase().includes(cfg.match.toLowerCase())) return false;
  return true;
}

/** Starts remediation bots for alerts created since the last poll. */
export async function pollAlerts(ctx: Ctx): Promise<number> {
  const cursor = await getSetting<number | null>(ctx.db, CURSOR_KEY, null);
  if (cursor === null) {
    // First poll: start from now, never from history.
    const [m] = rows<{ max: number | null }>(await ctx.db.execute(sql`select max(id)::int as max from alerts`));
    await setSetting(ctx.db, CURSOR_KEY, Number(m?.max ?? 0));
    return 0;
  }
  const fresh = await ctx.db.execute(sql`select a.id, a.service_id as "serviceId", s.name as "serviceName", a.summary, a.details, a.severity,
      a.source, a.dedup_key as "dedupKey", a.created_at as "createdAt"
    from alerts a left join services s on s.id = a.service_id
    where a.id > ${cursor} order by a.id asc limit 500`);
  const list = rows<AlertRow>(fresh);
  if (!list.length) return 0;
  const triggers = await ctx.db
    .select({ t: rpaTriggers, bot: rpaBots })
    .from(rpaTriggers)
    .innerJoin(rpaBots, eq(rpaBots.id, rpaTriggers.botId))
    .where(and(eq(rpaTriggers.type, 'alert'), eq(rpaTriggers.enabled, true)));
  let fired = 0;
  for (const { t, bot } of triggers) {
    const cfg = t.config as unknown as RpaAlertTriggerConfig;
    const cooldowns = { ...((t.state?.cooldowns as Record<string, number> | undefined) ?? {}) };
    const windowMs = Math.max(0, cfg.cooldownMinutes ?? 0) * 60_000;
    let changed = false;
    for (const a of list) {
      if (!alertMatches(cfg, bot.id, a)) continue;
      const last = cooldowns[a.dedupKey];
      if (last && Date.now() - last < windowMs) continue;
      cooldowns[a.dedupKey] = Date.now();
      changed = true;
      const alert = {
        id: a.id,
        summary: a.summary,
        details: a.details,
        severity: a.severity,
        source: a.source,
        dedupKey: a.dedupKey,
        serviceId: a.serviceId,
        service: a.serviceName ?? '',
        createdAt: new Date(a.createdAt).toISOString(),
        url: `${ctx.config.baseUrl.replace(/\/$/, '')}/alerts/${a.id}`,
      };
      const error = await fire(ctx, t, bot, async () => {
        const inputs: Record<string, unknown> = {};
        for (const [name, tpl] of Object.entries(cfg.inputs ?? {})) inputs[name] = renderText(tpl, { alert });
        await createRun(ctx, { bot, trigger: 'alert', triggerDetail: { triggerId: t.id, alertId: a.id, summary: a.summary, service: alert.service, severity: a.severity }, inputs, noKick: true });
      });
      if (!error) fired++;
    }
    if (changed) {
      for (const [k, at] of Object.entries(cooldowns)) if (Date.now() - at > Math.max(windowMs, 60_000)) delete cooldowns[k];
      await ctx.db
        .update(rpaTriggers)
        .set({ state: sql`coalesce(${rpaTriggers.state}, '{}'::jsonb) || ${JSON.stringify({ cooldowns })}::jsonb` })
        .where(eq(rpaTriggers.id, t.id));
    }
  }
  await setSetting(ctx.db, CURSOR_KEY, list[list.length - 1]!.id);
  if (fired) kick(ctx);
  return fired;
}

// ---------------------------------------------------------------- webhooks

/** A new webhook token: shown once; only its hash and a short prefix are stored. */
export function newWebhookToken(): { token: string; hash: string; prefix: string } {
  const token = `vrpa_${randomToken(24)}`;
  return { token, hash: sha256(token), prefix: token.slice(0, 10) };
}

export function tokenMatches(hash: string | null, token: string): boolean {
  if (!hash || !token) return false;
  const a = Buffer.from(sha256(token), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Maps a webhook body (and query string) to run inputs: JSONPath mappings first, then same-named keys. */
export function webhookInputs(def: Pick<RpaDefinition, 'inputs'>, cfg: RpaWebhookConfig, body: unknown, query: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const obj = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  for (const input of def.inputs ?? []) {
    const path = cfg.mapping?.[input.name];
    if (path) {
      const found = runJsonPath(body ?? {}, path);
      if (found.length) out[input.name] = found[0];
      continue;
    }
    if (Object.hasOwn(obj, input.name)) out[input.name] = obj[input.name];
    else if (typeof query[input.name] === 'string') out[input.name] = query[input.name];
  }
  return out;
}

// ---------------------------------------------------------------- work queues

/** Item fields as run inputs: an input named `item` gets the whole item as JSON text, others same-named data keys. */
export function itemInputs(def: Pick<RpaDefinition, 'inputs'>, item: { id: string; reference: string; data: Record<string, unknown> }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const input of def.inputs ?? []) {
    if (input.name === 'item' && input.type === 'string') out.item = JSON.stringify({ id: item.id, reference: item.reference, ...item.data });
    else if (input.name === 'reference' && !Object.hasOwn(item.data, 'reference')) out.reference = item.reference;
    else if (Object.hasOwn(item.data, input.name)) out[input.name] = item.data[input.name];
  }
  return out;
}

/** Hands new work queue items to the bots processing their queues, within each bot's concurrency. */
export async function pumpQueues(ctx: Ctx): Promise<number> {
  const triggers = await ctx.db
    .select({ t: rpaTriggers, bot: rpaBots })
    .from(rpaTriggers)
    .innerJoin(rpaBots, eq(rpaBots.id, rpaTriggers.botId))
    .where(and(eq(rpaTriggers.type, 'queue'), eq(rpaTriggers.enabled, true), eq(rpaBots.enabled, true), isNotNull(rpaBots.publishedVersion)));
  if (!triggers.length) return 0;
  const defs = await publishedDefinitions(ctx, [...new Set(triggers.map((x) => x.bot.id))]);
  let started = 0;
  for (const { t, bot } of triggers) {
    const def = defs.get(bot.id);
    const queueId = String((t.config as unknown as RpaQueueTriggerConfig).queueId ?? '');
    if (!def || !UUID_RE.test(queueId)) continue;
    const [active] = rows<{ n: number }>(
      await ctx.db.execute(sql`select count(*)::int as n from rpa_runs where bot_id = ${bot.id} and status in ('queued','running','waiting') and trigger <> 'debug'`),
    );
    const free = Math.max(0, withDefaultSettings(bot.settings).concurrency - Number(active?.n ?? 0));
    if (!free) continue;
    const claimed = await ctx.db.transaction(async (tx) => {
      const ids = rows<{ id: string }>(
        await tx.execute(sql`select id from rpa_queue_items where queue_id = ${queueId} and status = 'new'
          order by priority desc, created_at asc limit ${free} for update skip locked`),
      ).map((r) => r.id);
      if (!ids.length) return [];
      return tx
        .update(rpaQueueItems)
        .set({ status: 'in_progress', attempts: sql`${rpaQueueItems.attempts} + 1`, runId: null, startedAt: sql`now()` })
        .where(inArray(rpaQueueItems.id, ids))
        .returning();
    });
    for (const item of claimed) {
      try {
        const run = await createRun(ctx, {
          bot,
          trigger: 'queue',
          triggerDetail: { triggerId: t.id, queueId, itemId: item.id, reference: item.reference, attempt: item.attempts },
          inputs: itemInputs(def, item),
          priority: item.priority,
          itemId: item.id,
          noKick: true,
        });
        // A quick run may already have settled the item (and recorded its run id).
        await ctx.db
          .update(rpaQueueItems)
          .set({ runId: run.id })
          .where(and(eq(rpaQueueItems.id, item.id), eq(rpaQueueItems.status, 'in_progress'), isNull(rpaQueueItems.runId)));
        started++;
      } catch (err) {
        // Bad item data does not get better by retrying.
        await ctx.db
          .update(rpaQueueItems)
          .set({ status: 'failed', lastError: `Could not start a run: ${errorMessage(err)}`.slice(0, 2000), finishedAt: sql`now()` })
          .where(eq(rpaQueueItems.id, item.id));
      }
    }
    if (claimed.length) await ctx.db.update(rpaTriggers).set({ lastFiredAt: new Date(), lastError: null }).where(eq(rpaTriggers.id, t.id));
  }
  if (started) kick(ctx);
  return started;
}

/** Items left "in progress" by runs that ended without settling them (e.g. deleted runs) go back to new. */
export async function repairQueueItems(ctx: Ctx): Promise<number> {
  const res = await ctx.db.execute(sql`update rpa_queue_items i set status = 'new', run_id = null,
      last_error = coalesce(i.last_error, 'The run processing this item disappeared')
    where i.status = 'in_progress' and i.started_at < now() - interval '2 minutes'
      and not exists (select 1 from rpa_runs r where r.id = i.run_id and r.status in ('queued','running','waiting'))
    returning i.id`);
  return rows(res).length;
}
