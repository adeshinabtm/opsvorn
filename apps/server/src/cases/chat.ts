// Microsoft Teams (Adaptive Cards through a workflow webhook) and video bridges for incidents.
import { and, eq } from 'drizzle-orm';
import { caseIncidentLinks, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { addTimeline, keyOf, type IncidentRow } from '../engine/incident-core';
import { touchIncident } from '../engine/incidents';
import { badRequest, errorMessage } from '../lib/util';
import { BRIDGE_LABEL, type BridgeProvider } from '../shared/cases';
import { STATE_META, type IncidentState } from '../shared/incidents';
import { markConnection, openConnection, type ConnectionRow, type OpenConnection } from './connections';
import { callJson, isGone } from './http';
import { maxTimelineSeq, setLink, type IncidentLinkRow } from './slack';

// ------------------------------------------------------------------ Teams

const SEV_STYLE: Record<string, string> = { 'SEV-1': 'attention', 'SEV-2': 'warning', 'SEV-3': 'accent' };

export function adaptiveCard(input: { title: string; subtitle?: string; facts?: Array<[string, string]>; text?: string; url?: string; style?: string }) {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          msteams: { width: 'Full' },
          body: [
            {
              type: 'Container',
              style: input.style ?? 'default',
              items: [
                { type: 'TextBlock', text: input.title, weight: 'Bolder', size: 'Medium', wrap: true },
                ...(input.subtitle ? [{ type: 'TextBlock', text: input.subtitle, isSubtle: true, spacing: 'None', wrap: true }] : []),
              ],
            },
            ...(input.facts?.length ? [{ type: 'FactSet', facts: input.facts.map(([title, value]) => ({ title, value })) }] : []),
            ...(input.text ? [{ type: 'TextBlock', text: input.text, wrap: true }] : []),
          ],
          actions: input.url ? [{ type: 'Action.OpenUrl', title: 'Open in Opsvorn', url: input.url }] : [],
        },
      },
    ],
  };
}

export async function teamsPost(conn: OpenConnection, card: unknown): Promise<void> {
  const url = conn.secrets.webhookUrl;
  if (!url) throw badRequest('The Teams connection has no webhook URL');
  await callJson(url, { method: 'POST', body: card });
}

export async function teamsTest(conn: OpenConnection): Promise<{ ok: true }> {
  await teamsPost(conn, adaptiveCard({ title: 'Opsvorn is connected', subtitle: `Incident cards from ${conn.row.name} will appear in this channel.` }));
  return { ok: true };
}

const incidentUrl = (ctx: Ctx, inc: IncidentRow) => `${ctx.config.baseUrl.replace(/\/$/, '')}/incidents/${keyOf(inc)}`;

/** Posts the "declared" card and starts mirroring updates for this Teams connection. Retries a failed start. */
export async function startTeamsCards(ctx: Ctx, inc: IncidentRow, row: ConnectionRow): Promise<IncidentLinkRow> {
  return ctx.mutex.run(`teams:${inc.id}:${row.id}`, () => postDeclaredCard(ctx, inc, row));
}

async function postDeclaredCard(ctx: Ctx, inc: IncidentRow, row: ConnectionRow): Promise<IncidentLinkRow> {
  let [claimed] = await ctx.db
    .insert(caseIncidentLinks)
    // Pending until the declared card is out, so mirroring can't post an update before it.
    .values({ incidentId: inc.id, connectionId: row.id, kind: 'teams', name: row.name, status: 'pending' })
    .onConflictDoNothing()
    .returning();
  if (!claimed) {
    const [existing] = await ctx.db
      .select()
      .from(caseIncidentLinks)
      .where(and(eq(caseIncidentLinks.incidentId, inc.id), eq(caseIncidentLinks.connectionId, row.id)));
    if (existing?.status !== 'error') return existing!;
    claimed = existing;
  }
  const conn = openConnection(ctx, row);
  const [commander] = inc.commanderId ? await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, inc.commanderId)) : [];
  const [bridge] = await ctx.db
    .select({ url: caseIncidentLinks.url })
    .from(caseIncidentLinks)
    .where(and(eq(caseIncidentLinks.incidentId, inc.id), eq(caseIncidentLinks.kind, 'bridge')));
  try {
    await teamsPost(
      conn,
      adaptiveCard({
        title: `🚨 ${keyOf(inc)} declared: ${inc.title}`,
        subtitle: inc.private ? 'Private incident' : undefined,
        style: SEV_STYLE[inc.severity],
        facts: [
          ['Severity', inc.severity],
          ['State', STATE_META[(inc.state ?? 'active') as IncidentState]?.label ?? 'Active'],
          ['Commander', commander?.name ?? 'unassigned'],
          ...(bridge?.url ? ([['Bridge', bridge.url]] as Array<[string, string]>) : []),
        ],
        text: inc.private ? undefined : inc.summary.trim().slice(0, 1000) || undefined,
        url: incidentUrl(ctx, inc),
      }),
    );
    await markConnection(ctx, row.id, null);
    return setLink(ctx, claimed.id, { status: 'active', cursor: await maxTimelineSeq(ctx, inc.id), meta: { sentAt: new Date().toISOString() }, error: null });
  } catch (err) {
    await markConnection(ctx, row.id, errorMessage(err));
    return setLink(ctx, claimed.id, { status: 'error', error: errorMessage(err).slice(0, 500) });
  }
}

/** Posts one card with the new updates. A failed post keeps the cursor, so the next update retries it. */
export async function mirrorToTeams(ctx: Ctx, link: IncidentLinkRow, inc: IncidentRow, row: ConnectionRow, entries: Array<{ seq: number; type: string; body: string }>) {
  if (link.status !== 'active' || !row.enabled) return;
  const fresh = entries.filter((e) => e.seq > link.cursor && ['state', 'severity', 'status_update', 'role'].includes(e.type));
  const cursor = Math.max(link.cursor, ...entries.map((e) => e.seq));
  if (!fresh.length) {
    if (cursor !== link.cursor) await setLink(ctx, link.id, { cursor });
    return;
  }
  try {
    const resolved = inc.state === 'resolved';
    await teamsPost(
      openConnection(ctx, row),
      adaptiveCard({
        title: `${resolved ? '✅' : 'ℹ️'} ${keyOf(inc)}: ${inc.title}`,
        subtitle: `${inc.severity} · ${STATE_META[(inc.state ?? 'active') as IncidentState]?.label ?? 'Active'}`,
        style: resolved ? 'good' : SEV_STYLE[inc.severity],
        text: fresh.map((e) => `- ${e.body}`).join('\n'),
        url: incidentUrl(ctx, inc),
      }),
    );
    await setLink(ctx, link.id, { cursor, error: null, meta: { ...(link.meta ?? {}), sentAt: new Date().toISOString() } });
  } catch (err) {
    const error = errorMessage(err).slice(0, 500);
    if (isGone(err)) await setLink(ctx, link.id, { cursor, status: 'error', error });
    else await setLink(ctx, link.id, { error });
  }
}

// ------------------------------------------------------------------ video bridge

const slugOf = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');

export function bridgeUrl(template: string, inc: Pick<IncidentRow, 'id' | 'number' | 'title' | 'severity'>): string {
  const values: Record<string, string> = { key: keyOf(inc), number: String(inc.number), slug: slugOf(inc.title) || 'incident', id: inc.id, severity: inc.severity };
  return template.trim().replace(/\{\{\s*(key|number|slug|id|severity)\s*\}\}/g, (_, k: string) => encodeURIComponent(values[k]!));
}

function meetingUrl(conn: OpenConnection, inc: Pick<IncidentRow, 'id' | 'number' | 'title' | 'severity'>): string {
  const url = bridgeUrl(String(conn.config.urlTemplate ?? ''), inc);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw badRequest(`"${url}" is not a valid URL`);
  }
  if (!/^https?:$/.test(u.protocol)) throw badRequest('The meeting link must be http(s)');
  return url;
}

export function bridgeTest(conn: OpenConnection): { url: string } {
  return { url: meetingUrl(conn, { id: '00000000-0000-0000-0000-000000000000', number: 42, title: 'Checkout errors', severity: 'SEV-2' }) };
}

/** Adds the incident's bridge (meeting link, dial-in) and pins it to the timeline. Idempotent. */
export async function openBridge(ctx: Ctx, inc: IncidentRow, row: ConnectionRow, actor: { userId: string | null; name: string }): Promise<IncidentLinkRow> {
  return ctx.mutex.run(`bridge:${inc.id}`, () => insertBridge(ctx, inc, row, actor));
}

async function insertBridge(ctx: Ctx, inc: IncidentRow, row: ConnectionRow, actor: { userId: string | null; name: string }): Promise<IncidentLinkRow> {
  const [existing] = await ctx.db
    .select()
    .from(caseIncidentLinks)
    .where(and(eq(caseIncidentLinks.incidentId, inc.id), eq(caseIncidentLinks.kind, 'bridge')));
  if (existing) return existing;
  const conn = openConnection(ctx, row);
  const url = meetingUrl(conn, inc);
  const provider = (conn.config.provider || 'static') as BridgeProvider;
  const label = BRIDGE_LABEL[provider] ?? 'Bridge';
  const dialIn = String(conn.config.dialIn || '').trim() || null;
  const [link] = await ctx.db
    .insert(caseIncidentLinks)
    .values({ incidentId: inc.id, connectionId: row.id, kind: 'bridge', name: label, url, externalId: url, status: 'active', meta: { provider, dialIn } })
    .onConflictDoNothing()
    .returning();
  if (!link) {
    const [again] = await ctx.db
      .select()
      .from(caseIncidentLinks)
      .where(and(eq(caseIncidentLinks.incidentId, inc.id), eq(caseIncidentLinks.kind, 'bridge')));
    return again!;
  }
  await addTimeline(ctx.db, inc.id, {
    type: 'link',
    key: `bridge:${link.id}`,
    body: `${actor.name} opened the ${label} bridge${dialIn ? ` (dial-in ${dialIn})` : ''}`,
    authorId: actor.userId,
    meta: { url, title: `${label} bridge`, kind: 'war_room', source: 'bridge', dialIn },
  });
  await touchIncident(ctx, inc.id);
  return link;
}
