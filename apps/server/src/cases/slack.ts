// Slack: a channel per incident (invites, pinned brief, mirrored updates, archive on resolve),
// pinned messages copied to the timeline, and the slash command.
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { caseIncidentLinks, incidentResponders, incidents, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { addNote } from '../engine/incident-activity';
import { addTimeline, keyOf, loadRoles, type IncidentActor, type IncidentRow } from '../engine/incident-core';
import { declareIncident, findIncident, postStatusUpdate, touchIncident, updateIncident } from '../engine/incidents';
import { errorMessage, sleep } from '../lib/util';
import { INCIDENT_STATES, INCIDENT_STATUSES, SEVERITY_META, STATE_META, type IncidentSeverity, type IncidentState } from '../shared/incidents';
import type { IncidentStatus } from '../shared/types';
import { connectionsOfKind, markConnection, openConnection, safeEqual, type ConnectionRow, type OpenConnection } from './connections';
import { casesTrack } from './core';
import { callJson, RemoteError, trimUrl } from './http';

export type IncidentLinkRow = typeof caseIncidentLinks.$inferSelect;

export class SlackError extends RemoteError {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`Slack ${method}: ${code}`, 200);
  }
}

const apiBase = (conn: OpenConnection) => trimUrl(conn.config.apiUrl || 'https://slack.com/api');

/** Calls a Slack Web API method. Read methods go as GET with query arguments, the rest as JSON. */
export async function slack<T = any>(conn: OpenConnection, method: string, args: Record<string, unknown> = {}, read = false): Promise<T> {
  const headers = { authorization: `Bearer ${conn.secrets.botToken ?? ''}` };
  const url = `${apiBase(conn)}/${method}`;
  const res = read
    ? await callJson<any>(url, { method: 'GET', headers, query: args as Record<string, string | number> })
    : await callJson<any>(url, { method: 'POST', headers, body: args });
  if (!res || res.ok !== true) throw new SlackError(method, String(res?.error ?? 'unexpected_response'));
  return res as T;
}

export interface SlackIdentity {
  teamId: string;
  team: string;
  userId: string;
  user: string;
  url: string;
}

export async function slackTest(conn: OpenConnection): Promise<SlackIdentity> {
  const r = await slack(conn, 'auth.test', {}, true);
  return { teamId: r.team_id ?? '', team: r.team ?? '', userId: r.user_id ?? '', user: r.user ?? '', url: r.url ?? '' };
}

async function identityOf(ctx: Ctx, conn: OpenConnection): Promise<Partial<SlackIdentity>> {
  const id = conn.row.identity as Partial<SlackIdentity>;
  if (id?.teamId) return id;
  const fresh = await slackTest(conn);
  await markConnection(ctx, conn.row.id, null, { ...fresh });
  return fresh;
}

export function channelUrl(identity: Partial<SlackIdentity>, channelId: string): string {
  if (identity.url) return `${identity.url.replace(/\/?$/, '/')}archives/${channelId}`;
  return `https://app.slack.com/client/${identity.teamId ?? ''}/${channelId}`;
}

export function channelName(prefix: string, inc: Pick<IncidentRow, 'number' | 'title'>): string {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const head = `${clean(prefix) || 'inc'}-${inc.number}`;
  const slug = clean(inc.title).slice(0, 80 - head.length - 1).replace(/-+$/, '');
  return slug ? `${head}-${slug}` : head;
}

// ------------------------------------------------------------------ users

const userCache = new WeakMap<Ctx, Map<string, { at: number; value: { email: string | null; name: string } }>>();

async function slackUser(ctx: Ctx, conn: OpenConnection, slackUserId: string): Promise<{ email: string | null; name: string }> {
  let cache = userCache.get(ctx);
  if (!cache) userCache.set(ctx, (cache = new Map()));
  const key = `${conn.row.id}:${slackUserId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value;
  let value: { email: string | null; name: string } = { email: null, name: slackUserId };
  try {
    const r = await slack(conn, 'users.info', { user: slackUserId }, true);
    const p = r.user?.profile ?? {};
    value = { email: p.email ? String(p.email).toLowerCase() : null, name: p.real_name || p.display_name || r.user?.real_name || r.user?.name || slackUserId };
  } catch (err) {
    ctx.log.debug(`slack users.info ${slackUserId}: ${errorMessage(err)}`);
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** The Opsvorn user behind a Slack user (same email), plus a display name either way. */
async function opsvornUserOf(ctx: Ctx, conn: OpenConnection, slackUserId: string): Promise<{ id: string | null; name: string }> {
  const su = await slackUser(ctx, conn, slackUserId);
  if (su.email) {
    const [u] = await ctx.db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(sql`lower(${users.email}) = ${su.email}`);
    if (u) return { id: u.id, name: u.name };
  }
  return { id: null, name: su.name };
}

async function slackIdsFor(ctx: Ctx, conn: OpenConnection, userIds: string[]): Promise<string[]> {
  if (!userIds.length) return [];
  const rows = await ctx.db
    .select({ email: users.email })
    .from(users)
    .where(sql`${users.id} in (${sql.join(userIds.map((id) => sql`${id}`), sql`, `)})`);
  const out: string[] = [];
  for (const r of rows) {
    try {
      const res = await slack(conn, 'users.lookupByEmail', { email: r.email }, true);
      if (res.user?.id) out.push(String(res.user.id));
    } catch {
      // Not in the workspace.
    }
  }
  return out;
}

// ------------------------------------------------------------------ incident channels

const SEV_EMOJI: Record<string, string> = { 'SEV-1': ':red_circle:', 'SEV-2': ':large_orange_circle:', 'SEV-3': ':large_yellow_circle:' };

function briefBlocks(ctx: Ctx, inc: IncidentRow, extra: { commander: string | null; bridge: string | null }) {
  const url = `${ctx.config.baseUrl.replace(/\/$/, '')}/incidents/${keyOf(inc)}`;
  const lines = [
    `*Severity:* ${inc.severity}`,
    `*Commander:* ${extra.commander ?? 'unassigned'}`,
    ...(extra.bridge ? [`*Bridge:* <${extra.bridge}|join the call>`] : []),
    ...(inc.summary.trim() ? [`*Summary:* ${inc.summary.trim().slice(0, 1500)}`] : []),
  ];
  return [
    { type: 'header', text: { type: 'plain_text', text: `${keyOf(inc)}: ${inc.title}`.slice(0, 150) } },
    { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `<${url}|Open in Opsvorn> · \`/opsvorn help\` for commands · :pushpin: a message to add it to the timeline` }],
    },
  ];
}

async function bridgeUrlOf(ctx: Ctx, incidentId: string): Promise<string | null> {
  const [b] = await ctx.db
    .select({ url: caseIncidentLinks.url })
    .from(caseIncidentLinks)
    .where(and(eq(caseIncidentLinks.incidentId, incidentId), eq(caseIncidentLinks.kind, 'bridge')));
  return b?.url ?? null;
}

async function claimLink(ctx: Ctx, inc: IncidentRow, row: ConnectionRow, kind: string): Promise<{ link: IncidentLinkRow; fresh: boolean }> {
  const [claimed] = await ctx.db
    .insert(caseIncidentLinks)
    .values({ incidentId: inc.id, connectionId: row.id, kind, name: row.name })
    .onConflictDoNothing()
    .returning();
  if (claimed) return { link: claimed, fresh: true };
  const [existing] = await ctx.db
    .select()
    .from(caseIncidentLinks)
    .where(and(eq(caseIncidentLinks.incidentId, inc.id), eq(caseIncidentLinks.connectionId, row.id)));
  return { link: existing!, fresh: false };
}

export async function setLink(ctx: Ctx, id: string, patch: Partial<IncidentLinkRow>): Promise<IncidentLinkRow> {
  const [row] = await ctx.db
    .update(caseIncidentLinks)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(caseIncidentLinks.id, id))
    .returning();
  return row!;
}

export async function maxTimelineSeq(ctx: Ctx, incidentId: string): Promise<number> {
  const r = await ctx.db.execute<{ seq: string | null }>(sql`select max(seq) as seq from incident_timeline where incident_id = ${incidentId}`);
  return Number(r.rows[0]?.seq ?? 0);
}

/** Creates (or retries) the Slack channel of an incident. Safe to call twice. */
export async function createIncidentChannel(ctx: Ctx, inc: IncidentRow, row: ConnectionRow, actor: { userId: string | null; name: string }): Promise<IncidentLinkRow> {
  return ctx.mutex.run(`slack-channel:${inc.id}:${row.id}`, async () => {
    const { link } = await claimLink(ctx, inc, row, 'slack');
    if (link.externalId && link.status !== 'error') return link;
    const conn = openConnection(ctx, row);
    try {
      const identity = await identityOf(ctx, conn);
      const base = channelName(String(conn.config.channelPrefix || 'inc'), inc);
      let channel: { id: string; name: string } | null = null;
      for (let i = 0; i < 5 && !channel; i++) {
        const name = i ? `${base.slice(0, 77)}-${i + 1}` : base;
        try {
          const r = await slack(conn, 'conversations.create', { name, is_private: inc.private });
          channel = { id: r.channel.id, name: r.channel.name ?? name };
        } catch (err) {
          if (!(err instanceof SlackError && err.code === 'name_taken')) throw err;
        }
      }
      if (!channel) throw new Error('every candidate channel name is taken');
      const url = channelUrl(identity, channel.id);
      await setLink(ctx, link.id, { externalId: channel.id, name: `#${channel.name}`, url, status: 'active', error: null, cursor: await maxTimelineSeq(ctx, inc.id) });

      const [commander] = inc.commanderId ? await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, inc.commanderId)) : [];
      const responders = await ctx.db
        .select({ userId: incidentResponders.userId })
        .from(incidentResponders)
        .where(eq(incidentResponders.incidentId, inc.id));
      const invitees = new Set(
        String(conn.config.inviteUsers || '')
          .split(/[\s,]+/)
          .filter((s) => /^[UW][A-Z0-9]+$/.test(s)),
      );
      const opsvornIds = [inc.commanderId, ...Object.values((inc.roles ?? {}) as Record<string, string>), ...responders.map((r) => r.userId)].filter((x): x is string => Boolean(x));
      for (const id of await slackIdsFor(ctx, conn, [...new Set(opsvornIds)])) invitees.add(id);
      invitees.delete(identity.userId ?? '');
      if (invitees.size) {
        await slack(conn, 'conversations.invite', { channel: channel.id, users: [...invitees].slice(0, 100).join(',') }).catch((err) =>
          ctx.log.warn(`slack: inviting to #${channel!.name} failed: ${errorMessage(err)}`),
        );
      }
      await slack(conn, 'conversations.setTopic', { channel: channel.id, topic: `${keyOf(inc)} · ${inc.severity} · ${inc.title}`.slice(0, 250) }).catch(() => undefined);
      const brief = await slack(conn, 'chat.postMessage', {
        channel: channel.id,
        text: `${keyOf(inc)}: ${inc.title} (${inc.severity})`,
        blocks: briefBlocks(ctx, inc, { commander: commander?.name ?? null, bridge: await bridgeUrlOf(ctx, inc.id) }),
        unfurl_links: false,
      });
      if (brief?.ts) await slack(conn, 'pins.add', { channel: channel.id, timestamp: brief.ts }).catch(() => undefined);
      const announce = String(conn.config.announceChannel || '').trim();
      if (announce && !inc.private) {
        await slack(conn, 'chat.postMessage', {
          channel: announce.replace(/^#/, ''),
          text: `${SEV_EMOJI[inc.severity] ?? ':rotating_light:'} *${keyOf(inc)}* (${inc.severity}) declared: ${inc.title}. Join <#${channel.id}>.`,
          unfurl_links: false,
        }).catch((err) => ctx.log.warn(`slack: announcement failed: ${errorMessage(err)}`));
      }
      await addTimeline(ctx.db, inc.id, {
        type: 'link',
        key: `slack:${link.id}`,
        body: `${actor.name} opened the Slack channel #${channel.name}`,
        authorId: actor.userId,
        meta: { url, title: `Slack #${channel.name}`, kind: 'war_room', source: 'slack' },
      });
      await markConnection(ctx, row.id, null);
      await touchIncident(ctx, inc.id);
      return (await ctx.db.select().from(caseIncidentLinks).where(eq(caseIncidentLinks.id, link.id)))[0]!;
    } catch (err) {
      const msg = errorMessage(err).slice(0, 500);
      await markConnection(ctx, row.id, msg);
      return setLink(ctx, link.id, { status: 'error', error: msg });
    }
  });
}

const ENTRY_EMOJI: Record<string, string> = { state: ':traffic_light:', severity: ':rotating_light:', status_update: ':mega:', role: ':bust_in_silhouette:' };
const MIRRORED = new Set(Object.keys(ENTRY_EMOJI));

/**
 * Posts new incident updates to the channel and archives it when the incident resolves (if configured).
 * The cursor only moves past what was posted, so a failed post is retried with the next update.
 */
export async function mirrorToSlack(ctx: Ctx, link: IncidentLinkRow, inc: IncidentRow, entries: Array<{ seq: number; type: string; body: string }>): Promise<void> {
  if (link.status !== 'active' || !link.externalId) return;
  const [row] = await connectionsOfKind(ctx, 'slack', false).then((all) => all.filter((r) => r.id === link.connectionId));
  if (!row?.enabled) return;
  const conn = openConnection(ctx, row);
  const fresh = entries.filter((e) => e.seq > link.cursor).sort((a, b) => a.seq - b.seq);
  if (!fresh.length) return;
  let done = link.cursor;
  try {
    for (const e of fresh) {
      if (MIRRORED.has(e.type)) {
        await slack(conn, 'chat.postMessage', { channel: link.externalId, text: `${ENTRY_EMOJI[e.type]} ${e.body}`.slice(0, 3000), unfurl_links: false });
      }
      done = e.seq;
    }
    if (inc.state === 'resolved' && conn.config.archiveOnResolve && fresh.some((e) => e.type === 'state' || e.type === 'status_update')) {
      await slack(conn, 'chat.postMessage', {
        channel: link.externalId,
        text: `:white_check_mark: ${keyOf(inc)} is resolved. This channel is being archived; the timeline stays in Opsvorn.`,
      });
      await slack(conn, 'conversations.archive', { channel: link.externalId }).catch((err) => {
        if (!(err instanceof SlackError && err.code === 'already_archived')) throw err;
      });
      await setLink(ctx, link.id, { cursor: done, status: 'archived', error: null });
      return;
    }
    await setLink(ctx, link.id, { cursor: done, error: null });
  } catch (err) {
    const error = errorMessage(err).slice(0, 500);
    // Archived or deleted in Slack: stop mirroring instead of retrying forever.
    if (err instanceof SlackError && ['is_archived', 'channel_not_found'].includes(err.code)) {
      await setLink(ctx, link.id, { cursor: fresh.at(-1)!.seq, status: err.code === 'is_archived' ? 'archived' : 'error', error });
    } else {
      await setLink(ctx, link.id, { cursor: done, error });
    }
  }
}

// ------------------------------------------------------------------ inbound requests

/** Finds the Slack connection whose signing secret produced this request's signature. */
export async function verifySlack(ctx: Ctx, headers: Record<string, unknown>, raw: string): Promise<OpenConnection | null> {
  const ts = String(headers['x-slack-request-timestamp'] ?? '');
  const sig = String(headers['x-slack-signature'] ?? '');
  if (!/^\d+$/.test(ts) || !sig.startsWith('v0=')) return null;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 5 * 60) return null;
  for (const row of await connectionsOfKind(ctx, 'slack', true)) {
    let conn: OpenConnection;
    try {
      conn = openConnection(ctx, row);
    } catch {
      continue;
    }
    const secret = conn.secrets.signingSecret;
    if (!secret) continue;
    const want = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
    if (safeEqual(want, sig)) return conn;
  }
  return null;
}

/** The incident whose channel this is, if any. */
async function incidentOfChannel(ctx: Ctx, conn: OpenConnection, channelId: string): Promise<IncidentRow | null> {
  const [l] = await ctx.db
    .select({ incidentId: caseIncidentLinks.incidentId })
    .from(caseIncidentLinks)
    .where(and(eq(caseIncidentLinks.connectionId, conn.row.id), eq(caseIncidentLinks.kind, 'slack'), eq(caseIncidentLinks.externalId, channelId)));
  if (!l) return null;
  const [row] = await ctx.db.select().from(incidents).where(eq(incidents.id, l.incidentId));
  return row ?? null;
}

const slackText = (s: string) =>
  s
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

async function resolveSlackMentions(ctx: Ctx, conn: OpenConnection, text: string): Promise<string> {
  const ids = [...new Set([...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]!))];
  let out = text;
  for (const id of ids.slice(0, 10)) {
    const u = await slackUser(ctx, conn, id);
    out = out.replace(new RegExp(`<@${id}(?:\\|[^>]*)?>`, 'g'), `@${u.name}`);
  }
  return slackText(out);
}

export interface SlashReply {
  response_type: 'ephemeral' | 'in_channel';
  text: string;
}

const help = (slash: string) => [
  '*Opsvorn incident commands*',
  `\`${slash} declare <title> [sev1-5]\` declare an incident (opens a channel)`,
  `\`${slash} status <active|stable|resolved|investigating|identified|monitoring> [message]\` change the state or post a status update`,
  `\`${slash} sev <1-5>\` change the severity`,
  `\`${slash} role <commander|role> @person\` assign a role`,
  `\`${slash} note <text>\` add a note to the timeline`,
  `\`${slash} resolve [message]\` resolve the incident`,
  `Outside an incident channel, put the incident first: \`${slash} status INC-42 stable\`.`,
  'React with :pushpin: (or pin a message) to copy it into the timeline.',
].join('\n');

function parseSeverity(token: string | undefined): IncidentSeverity | null {
  const m = /^(?:sev-?)?([1-5])$/i.exec(token ?? '');
  return m ? (`SEV-${m[1]}` as IncidentSeverity) : null;
}

/** Runs the slash command (/opsvorn). Replies within Slack's 3 s window; slow work finishes via response_url. */
export async function handleSlashCommand(ctx: Ctx, conn: OpenConnection, form: Record<string, string>): Promise<SlashReply> {
  const work = runCommand(ctx, conn, form).catch((err): SlashReply => ({ response_type: 'ephemeral', text: `:warning: ${errorMessage(err)}` }));
  const quick = await Promise.race([work, sleep(2500).then(() => null)]);
  if (quick) return quick;
  const responseUrl = form.response_url ?? '';
  casesTrack(ctx, 'slack command', async () => {
    const reply = await work;
    if (responseUrl && allowedResponseUrl(conn, responseUrl)) await callJson(responseUrl, { method: 'POST', body: reply });
  });
  return { response_type: 'ephemeral', text: 'Working on it…' };
}

function allowedResponseUrl(conn: OpenConnection, url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && u.hostname === 'hooks.slack.com') return true;
    return u.origin === new URL(apiBase(conn)).origin;
  } catch {
    return false;
  }
}

async function runCommand(ctx: Ctx, conn: OpenConnection, form: Record<string, string>): Promise<SlashReply> {
  const text = (form.text ?? '').trim();
  const slash = /^\/[\w-]{1,40}$/.test(form.command ?? '') ? form.command! : '/opsvorn';
  const [sub = 'help', ...rest] = text.split(/\s+/);
  const cmd = sub.toLowerCase();
  if (cmd === 'help' || !text) return { response_type: 'ephemeral', text: help(slash) };
  const who = await opsvornUserOf(ctx, conn, form.user_id ?? '');
  const actor: IncidentActor = { userId: who.id, name: who.name, via: 'slack' };

  if (cmd === 'declare') {
    let words = rest;
    const sev = parseSeverity(words[words.length - 1]);
    if (sev) words = words.slice(0, -1);
    const title = words.join(' ').trim();
    if (!title) return { response_type: 'ephemeral', text: `Usage: \`${slash} declare <title> [sev1-5]\`` };
    const inc = await declareIncident(ctx, { title: slackText(title), severity: sev ?? 'SEV-3', commanderId: who.id }, actor);
    casesTrack(ctx, 'slack channel', () => createIncidentChannel(ctx, inc, conn.row, actor));
    return {
      response_type: 'in_channel',
      text: `${SEV_EMOJI[inc.severity] ?? ':rotating_light:'} ${who.name} declared *${keyOf(inc)}* (${inc.severity}): ${inc.title}. An incident channel is on its way.`,
    };
  }

  let args = rest;
  let inc = await incidentOfChannel(ctx, conn, form.channel_id ?? '');
  if (/^(inc-)?\d+$/i.test(args[0] ?? '') && (!inc || /^inc-/i.test(args[0]!))) {
    inc = (await findIncident(ctx, args[0]!)) ?? null;
    args = args.slice(1);
  }
  if (!inc) return { response_type: 'ephemeral', text: `Run this in an incident channel, or name the incident: \`${slash} status INC-42 stable\`.` };
  if (inc.private && !who.id) return { response_type: 'ephemeral', text: `${keyOf(inc)} is private; link your Slack email to an Opsvorn account first.` };
  const key = keyOf(inc);
  const rest2 = args.join(' ').trim();

  switch (cmd) {
    case 'status': {
      const target = (args[0] ?? '').toLowerCase();
      const message = slackText(args.slice(1).join(' ').trim());
      const isState = (INCIDENT_STATES as readonly string[]).includes(target);
      // "resolved" is both a status and a state: without a message it just resolves.
      if ((INCIDENT_STATUSES as string[]).includes(target) && (message || !isState)) {
        if (!message) return { response_type: 'ephemeral', text: `A status update needs a message: \`${slash} status monitoring Fix deployed, watching error rates\`` };
        await postStatusUpdate(ctx, inc, { status: target as IncidentStatus, message }, actor);
        return { response_type: 'in_channel', text: `:mega: ${who.name} posted ${/^[aeiou]/.test(target) ? 'an' : 'a'} ${target} update on ${key}: ${message}` };
      }
      if (!isState) return { response_type: 'ephemeral', text: `Usage: \`${slash} status <active|stable|resolved> [message]\`` };
      await updateIncident(ctx, inc, { state: target as IncidentState }, actor);
      if (message) await addNote(ctx, inc, { type: 'note', body: message }, actor);
      return { response_type: 'in_channel', text: `:traffic_light: ${who.name} set ${key} to ${STATE_META[target as IncidentState].label}${message ? `: ${message}` : ''}` };
    }
    case 'resolve': {
      const message = slackText(rest2);
      if (message) await postStatusUpdate(ctx, inc, { status: 'resolved', message }, actor);
      else await updateIncident(ctx, inc, { state: 'resolved' }, actor);
      return { response_type: 'in_channel', text: `:white_check_mark: ${who.name} resolved ${key}${message ? `: ${message}` : ''}` };
    }
    case 'sev':
    case 'severity': {
      const sev = parseSeverity(args[0]);
      if (!sev) return { response_type: 'ephemeral', text: `Usage: \`${slash} sev <1-5>\`` };
      await updateIncident(ctx, inc, { severity: sev }, actor);
      return { response_type: 'in_channel', text: `${SEV_EMOJI[sev] ?? ':rotating_light:'} ${who.name} changed ${key} to ${sev} (${SEVERITY_META[sev].description.split(':')[0]})` };
    }
    case 'note': {
      if (!rest2) return { response_type: 'ephemeral', text: `Usage: \`${slash} note <text>\`` };
      const body = await resolveSlackMentions(ctx, conn, rest2);
      await addNote(ctx, inc, { type: 'note', body }, actor);
      return { response_type: 'ephemeral', text: `:memo: Added to the ${key} timeline.` };
    }
    case 'role': {
      const roleWord = (args[0] ?? '').toLowerCase();
      const mention = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/.exec(args.slice(1).join(' '));
      if (!roleWord || !mention) return { response_type: 'ephemeral', text: `Usage: \`${slash} role <commander|role> @person\`` };
      const target = await opsvornUserOf(ctx, conn, mention[1]!);
      if (!target.id) return { response_type: 'ephemeral', text: `${target.name} has no Opsvorn account with the same email.` };
      if (['commander', 'ic', 'incident_commander'].includes(roleWord)) {
        await updateIncident(ctx, inc, { commanderId: target.id }, actor);
        return { response_type: 'in_channel', text: `:bust_in_silhouette: ${target.name} is now the commander of ${key}` };
      }
      const roles = await loadRoles(ctx.db);
      const role = roles.find((r) => r.key === roleWord || r.key.startsWith(roleWord) || r.name.toLowerCase().startsWith(roleWord));
      if (!role) return { response_type: 'ephemeral', text: `Unknown role. Roles: commander, ${roles.map((r) => r.key).join(', ')}` };
      await updateIncident(ctx, inc, { roles: { [role.key]: target.id } }, actor);
      return { response_type: 'in_channel', text: `:bust_in_silhouette: ${target.name} is now ${role.name} of ${key}` };
    }
    default:
      return { response_type: 'ephemeral', text: `Unknown command "${cmd}".\n${help(slash)}` };
  }
}

/** Handles the Events API: the URL check, and pinned / :pushpin:-reacted messages in incident channels. */
export function handleSlackEvent(ctx: Ctx, conn: OpenConnection, body: any): { challenge?: string } {
  if (body?.type === 'url_verification') return { challenge: String(body.challenge ?? '') };
  if (body?.type !== 'event_callback') return {};
  const ev = body.event ?? {};
  if (ev.type === 'reaction_added' && ['pushpin', 'round_pushpin'].includes(ev.reaction) && ev.item?.type === 'message') {
    casesTrack(ctx, 'slack pin', () => pinToTimeline(ctx, conn, String(ev.item.channel), String(ev.item.ts), ev.user ? String(ev.user) : null));
  } else if (ev.type === 'pin_added' && ev.item?.type === 'message') {
    const channel = String(ev.channel_id ?? ev.item.channel ?? '');
    casesTrack(ctx, 'slack pin', () => pinToTimeline(ctx, conn, channel, String(ev.item.message?.ts ?? ''), ev.user ? String(ev.user) : null, ev.item.message));
  }
  return {};
}

async function fetchMessage(conn: OpenConnection, channel: string, ts: string): Promise<{ text: string; user?: string } | null> {
  const h = await slack(conn, 'conversations.history', { channel, latest: ts, inclusive: 'true', limit: 1 }, true).catch(() => null);
  const m = h?.messages?.find((x: any) => x.ts === ts);
  if (m) return m;
  const r = await slack(conn, 'conversations.replies', { channel, ts, inclusive: 'true', limit: 1 }, true).catch(() => null);
  return r?.messages?.find((x: any) => x.ts === ts) ?? null;
}

export async function pinToTimeline(ctx: Ctx, conn: OpenConnection, channel: string, ts: string, pinnedBy: string | null, message?: any): Promise<boolean> {
  if (!channel || !ts) return false;
  const inc = await incidentOfChannel(ctx, conn, channel);
  if (!inc) return false;
  const msg = message?.text ? message : await fetchMessage(conn, channel, ts);
  if (!msg?.text) return false;
  if (msg.bot_id && /^:(traffic_light|rotating_light|mega|bust_in_silhouette):/.test(msg.text)) return false;
  const author = msg.user ? await opsvornUserOf(ctx, conn, String(msg.user)) : { id: null, name: 'Slack' };
  const identity = await identityOf(ctx, conn).catch(() => ({}) as Partial<SlackIdentity>);
  const link = `${channelUrl(identity, channel)}/p${ts.replace('.', '')}`;
  const body = `${author.name} in Slack: ${await resolveSlackMentions(ctx, conn, String(msg.text))}`.slice(0, 5000);
  const id = await addTimeline(ctx.db, inc.id, {
    type: 'note',
    key: `slack:${channel}:${ts}`,
    body,
    system: false,
    authorId: author.id,
    at: new Date(Math.round(Number(ts) * 1000)),
    meta: { source: 'slack', url: link, pinnedBy },
  });
  if (id) await touchIncident(ctx, inc.id);
  return Boolean(id);
}

export async function slackConnectionsFor(ctx: Ctx): Promise<ConnectionRow[]> {
  return connectionsOfKind(ctx, 'slack', true);
}
