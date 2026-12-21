import { eq } from 'drizzle-orm';
import { oncallSlackSync } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { onCallAt } from '../engine/oncall';
import { errorMessage } from '../lib/util';
import { iso, loadSchedules, overridesFor, userDirectory } from './common';

// Slack user-group sync: each schedule can own a Slack user group (@payments-oncall) whose members
// are always the people currently on call, so "@payments-oncall" in Slack reaches the right person.

export interface SlackSettings {
  botToken?: string;
  /** Override for tests and Slack-compatible gateways. */
  apiBase?: string;
}

const SETTING = 'oncall_slack';
const RESYNC_MS = 60 * 60_000;
const LOOKUP_TTL_MS = 6 * 60 * 60_000;
const lookupCache = new Map<string, { id: string | null; at: number }>();

export const getSlackSettings = (ctx: Ctx) => getSetting<SlackSettings>(ctx.db, SETTING, {});

export async function saveSlackSettings(ctx: Ctx, input: { botToken?: string | null; apiBase?: string | null }) {
  const cur = await getSlackSettings(ctx);
  const next: SlackSettings = { ...cur };
  if (input.botToken !== undefined) {
    if (input.botToken) next.botToken = input.botToken.trim();
    else delete next.botToken;
  }
  if (input.apiBase !== undefined) {
    if (input.apiBase) next.apiBase = input.apiBase.replace(/\/+$/, '');
    else delete next.apiBase;
  }
  await setSetting(ctx.db, SETTING, next);
  lookupCache.clear();
  return next;
}

export const maskToken = (t?: string) => (t ? `${t.slice(0, 5)}…${t.slice(-4)}` : null);

async function slackCall(s: SlackSettings, method: string, init: { query?: Record<string, string>; body?: Record<string, unknown> }) {
  const base = s.apiBase || 'https://slack.com/api';
  const url = `${base}/${method}${init.query ? `?${new URLSearchParams(init.query)}` : ''}`;
  const res = await fetch(url, {
    method: init.body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${s.botToken}`, ...(init.body ? { 'content-type': 'application/json; charset=utf-8' } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 429) throw new Error(`Slack rate limit (retry after ${res.headers.get('retry-after') ?? '?'}s)`);
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; user?: { id?: string } };
  return json;
}

async function slackIdFor(s: SlackSettings, email: string): Promise<string | null> {
  const hit = lookupCache.get(email);
  if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) return hit.id;
  const json = await slackCall(s, 'users.lookupByEmail', { query: { email } });
  if (!json.ok && json.error !== 'users_not_found') throw new Error(`users.lookupByEmail: ${json.error ?? 'request failed'}`);
  const id = json.ok ? (json.user?.id ?? null) : null;
  lookupCache.set(email, { id, at: Date.now() });
  return id;
}

export interface SlackSyncResult {
  scheduleId: string;
  scheduleName: string;
  userGroupId: string;
  members: string[];
  changed: boolean;
  error: string | null;
}

/** Pushes the current on-call people of every schedule with a Slack user group. */
export async function slackSync(ctx: Ctx, now = new Date(), opts: { force?: boolean; scheduleIds?: string[] } = {}): Promise<SlackSyncResult[]> {
  const settings = await getSlackSettings(ctx);
  if (!settings.botToken) return [];
  const list = (await loadSchedules(ctx, opts.scheduleIds)).filter((s) => s.slackUserGroupId);
  if (!list.length) return [];
  const overrides = await overridesFor(
    ctx,
    list.map((s) => s.id),
    now,
    new Date(now.getTime() + 1000),
  );
  const prev = await ctx.db.select().from(oncallSlackSync);
  const dir = await userDirectory(ctx);
  const out: SlackSyncResult[] = [];
  for (const s of list) {
    const group = s.slackUserGroupId!;
    const last = prev.find((p) => p.scheduleId === s.id);
    const onCall = onCallAt(
      s,
      overrides.filter((o) => o.scheduleId === s.id),
      now,
    );
    let error: string | null = null;
    let members: string[] = [];
    let changed = false;
    let syncedAt = last?.syncedAt ?? null;
    try {
      const missing: string[] = [];
      for (const userId of onCall) {
        const email = dir.get(userId)?.email;
        const id = email ? await slackIdFor(settings, email) : null;
        if (id) members.push(id);
        else missing.push(dir.get(userId)?.name ?? userId);
      }
      members = [...new Set(members)].sort();
      if (missing.length) error = `No Slack account found for ${missing.join(', ')}`;
      if (!members.length) {
        // Slack rejects empty user groups: keep the previous members until someone is on call.
        error = error ?? 'Nobody is on call; kept the previous members';
        members = last?.slackUserIds ?? [];
      } else {
        const same = last && last.userGroupId === group && last.slackUserIds.join(',') === members.join(',');
        const failedBefore = Boolean(last?.error && !/^(No Slack account|Nobody is on call)/.test(last.error));
        const fresh = last?.syncedAt && now.getTime() - last.syncedAt.getTime() < RESYNC_MS && !failedBefore;
        if (!same || !fresh || opts.force) {
          const json = await slackCall(settings, 'usergroups.users.update', { body: { usergroup: group, users: members.join(',') } });
          if (!json.ok) throw new Error(`usergroups.users.update: ${json.error ?? 'request failed'}`);
          changed = !same;
          syncedAt = now;
        }
      }
    } catch (err) {
      error = errorMessage(err).slice(0, 300);
      members = last?.slackUserIds ?? [];
    }
    const values = { scheduleId: s.id, userGroupId: group, slackUserIds: members, syncedAt, error, updatedAt: now };
    await ctx.db.insert(oncallSlackSync).values(values).onConflictDoUpdate({ target: oncallSlackSync.scheduleId, set: values });
    if (changed) ctx.log.info(`slack: ${s.name} on-call group now ${members.join(', ')}`);
    out.push({ scheduleId: s.id, scheduleName: s.name, userGroupId: group, members, changed, error });
  }
  return out;
}

export async function slackStatus(ctx: Ctx) {
  const settings = await getSlackSettings(ctx);
  const rows = await ctx.db.select().from(oncallSlackSync);
  const list = (await loadSchedules(ctx)).filter((s) => s.slackUserGroupId);
  return {
    configured: Boolean(settings.botToken),
    token: maskToken(settings.botToken),
    apiBase: settings.apiBase ?? null,
    schedules: list.map((s) => {
      const r = rows.find((x) => x.scheduleId === s.id);
      return {
        scheduleId: s.id,
        scheduleName: s.name,
        userGroupId: s.slackUserGroupId,
        members: r?.slackUserIds ?? [],
        syncedAt: iso(r?.syncedAt),
        error: r?.error ?? null,
      };
    }),
  };
}

export async function clearSlackSync(ctx: Ctx, scheduleId: string) {
  await ctx.db.delete(oncallSlackSync).where(eq(oncallSlackSync.scheduleId, scheduleId));
}
