// Incident collaboration: what happens when an incident is declared (bridge, Slack channel, Teams
// card, tickets), mirroring of later updates, and the integrations card of the incident page.
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { caseConnections, caseIncidentLinks, caseLinks, caseProjects, cases, caseTickets, incidents, incidentTimeline } from '../db/schema';
import type { Ctx } from '../engine/context';
import { addTimeline, onIncidentDeclared, type IncidentRow } from '../engine/incident-core';
import { touchIncident } from '../engine/incidents';
import { badRequest, notFound } from '../lib/util';
import {
  autoApplies,
  caseKey,
  normalizeStatuses,
  statusDef,
  TICKET_KINDS,
  type AutoSeverity,
  type BridgeProvider,
  type IncidentIntegrations,
  type TicketKind,
} from '../shared/cases';
import { connectionsOfKind, getConnection, openConnection, type ConnectionRow } from './connections';
import { casesTrack } from './core';
import { mirrorToTeams, openBridge, startTeamsCards } from './chat';
import { startCaseAutomation } from './rules';
import { createIncidentChannel, mirrorToSlack, SlackError, slack } from './slack';
import { createIncidentTicket, deleteTicket, mirrorIncidentTicket, ticketView } from './tickets';

const AUTO = { userId: null, name: 'Opsvorn' };

function autoSetting(row: ConnectionRow, key: string, fallback: AutoSeverity): AutoSeverity {
  const v = (row.config ?? {})[key];
  return typeof v === 'string' && v ? (v as AutoSeverity) : fallback;
}

/** Declare hook: the bridge first (pages carry its link), the rest in the background. */
async function onDeclared(ctx: Ctx, inc: IncidentRow): Promise<void> {
  const all = await ctx.db.select().from(caseConnections).where(eq(caseConnections.enabled, true)).orderBy(asc(caseConnections.createdAt));
  const bridge = all.find((r) => r.kind === 'bridge' && autoApplies(autoSetting(r, 'autoBridge', 'SEV-2'), inc.severity));
  if (bridge) await openBridge(ctx, inc, bridge, AUTO).catch((err) => ctx.log.warn(`cases: bridge for incident failed: ${String(err)}`));
  for (const r of all) {
    if (r.kind === 'slack' && autoApplies(autoSetting(r, 'autoChannel', 'SEV-3'), inc.severity)) {
      casesTrack(ctx, 'slack channel', () => createIncidentChannel(ctx, inc, r, AUTO));
    } else if (r.kind === 'teams' && autoApplies(autoSetting(r, 'autoCards', 'any'), inc.severity)) {
      casesTrack(ctx, 'teams card', () => startTeamsCards(ctx, inc, r));
    } else if (TICKET_KINDS.includes(r.kind as TicketKind) && autoApplies(autoSetting(r, 'autoIncidents', 'off'), inc.severity)) {
      casesTrack(ctx, 'incident ticket', () => createIncidentTicket(ctx, inc, r.id, AUTO));
    }
  }
}

/** Sends incident timeline entries newer than each destination's cursor to Slack, Teams and tickets. */
export async function mirrorIncident(ctx: Ctx, incidentId: string, onStart?: () => void): Promise<void> {
  await ctx.mutex.run(`cases:incident:${incidentId}`, async () => {
    onStart?.();
    const links = await ctx.db
      .select()
      .from(caseIncidentLinks)
      .where(and(eq(caseIncidentLinks.incidentId, incidentId), inArray(caseIncidentLinks.kind, ['slack', 'teams']), eq(caseIncidentLinks.status, 'active')));
    const tickets = await ctx.db.select().from(caseTickets).where(eq(caseTickets.incidentId, incidentId));
    if (!links.length && !tickets.length) return;
    const [inc] = await ctx.db.select().from(incidents).where(eq(incidents.id, incidentId));
    if (!inc) return;
    const from = Math.min(...links.map((l) => l.cursor), ...tickets.map((t) => t.cursor));
    const entries = await ctx.db
      .select({ seq: incidentTimeline.seq, type: incidentTimeline.type, body: incidentTimeline.body })
      .from(incidentTimeline)
      .where(and(eq(incidentTimeline.incidentId, incidentId), gt(incidentTimeline.seq, from)))
      .orderBy(asc(incidentTimeline.seq))
      .limit(200);
    if (!entries.length) return;
    const conns = new Map((await ctx.db.select().from(caseConnections)).map((c) => [c.id, c]));
    for (const l of links) {
      const row = conns.get(l.connectionId);
      if (!row) continue;
      if (l.kind === 'slack') await mirrorToSlack(ctx, l, inc, entries);
      else await mirrorToTeams(ctx, l, inc, row, entries);
    }
    for (const t of tickets) await mirrorIncidentTicket(ctx, t, inc, entries);
  });
}

/** Registers the declare hook and bus listeners. Returns a function that removes them. */
export function startCaseIncidentSync(ctx: Ctx): () => void {
  const offDeclare = onIncidentDeclared(ctx, (row) => onDeclared(ctx, row));
  const offAutomation = startCaseAutomation(ctx);
  const queued = new Set<string>();
  const offBus = ctx.bus.subscribe((e) => {
    if (e.type !== 'incident' || queued.has(e.incidentId)) return;
    queued.add(e.incidentId);
    // Events that arrive before the queued run starts are covered by it; later ones queue another run.
    casesTrack(ctx, 'incident mirror', () => mirrorIncident(ctx, e.incidentId, () => queued.delete(e.incidentId)));
  });
  return () => {
    offDeclare();
    offAutomation();
    offBus();
  };
}

// ------------------------------------------------------------------ integrations card

export async function incidentIntegrations(ctx: Ctx, inc: IncidentRow): Promise<IncidentIntegrations> {
  const links = await ctx.db.select().from(caseIncidentLinks).where(eq(caseIncidentLinks.incidentId, inc.id)).orderBy(asc(caseIncidentLinks.createdAt));
  const conns = await ctx.db.select().from(caseConnections).orderBy(asc(caseConnections.name));
  const byId = new Map(conns.map((c) => [c.id, c]));
  const tickets = await ctx.db.select().from(caseTickets).where(eq(caseTickets.incidentId, inc.id)).orderBy(asc(caseTickets.createdAt));
  const linkedCases = await ctx.db
    .select({ c: cases, p: caseProjects })
    .from(caseLinks)
    .innerJoin(cases, eq(cases.id, caseLinks.caseId))
    .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
    .where(and(eq(caseLinks.kind, 'incident'), eq(caseLinks.ref, inc.id)))
    .orderBy(desc(cases.createdAt))
    .limit(20);
  const slackLink = links.find((l) => l.kind === 'slack');
  const bridge = links.find((l) => l.kind === 'bridge');
  const enabled = conns.filter((c) => c.enabled);
  return {
    slack: slackLink
      ? { id: slackLink.id, channelId: slackLink.externalId, name: slackLink.name, url: slackLink.url, status: slackLink.status, error: slackLink.error }
      : null,
    bridge: bridge?.url
      ? { id: bridge.id, url: bridge.url, provider: ((bridge.meta as { provider?: BridgeProvider })?.provider ?? 'static') as BridgeProvider, dialIn: ((bridge.meta as { dialIn?: string })?.dialIn ?? null) || null }
      : null,
    teams: links
      .filter((l) => l.kind === 'teams')
      .map((l) => ({ id: l.id, name: l.name, status: l.status, error: l.error, sentAt: ((l.meta as { sentAt?: string })?.sentAt ?? null) || null })),
    tickets: tickets.map((t) => ticketView(t, byId.get(t.connectionId) ?? { name: 'Deleted connection', kind: 'jira' })),
    cases: linkedCases.map(({ c, p }) => {
      const def = statusDef(normalizeStatuses(p.statuses), c.status);
      return { id: c.id, key: caseKey(p.key, c.number), title: c.title, status: c.status, statusName: def.name, category: def.category };
    }),
    available: {
      slack: enabled.some((c) => c.kind === 'slack'),
      bridge: enabled.some((c) => c.kind === 'bridge'),
      teams: enabled.some((c) => c.kind === 'teams'),
      ticketConnections: enabled.filter((c) => TICKET_KINDS.includes(c.kind as TicketKind)).map((c) => ({ id: c.id, name: c.name, kind: c.kind as TicketKind })),
    },
  };
}

async function pickConnection(ctx: Ctx, kind: 'slack' | 'teams' | 'bridge', connectionId?: string | null): Promise<ConnectionRow> {
  if (connectionId) {
    const row = await getConnection(ctx, connectionId);
    if (row.kind !== kind) throw badRequest(`That is not a ${kind} connection`);
    if (!row.enabled) throw badRequest(`The connection "${row.name}" is disabled`);
    return row;
  }
  const [row] = await connectionsOfKind(ctx, kind, true);
  if (!row) throw badRequest(`Add a ${kind === 'bridge' ? 'video bridge' : kind === 'slack' ? 'Slack' : 'Teams'} connection in Cases → Settings first`);
  return row;
}

export async function addIncidentIntegration(
  ctx: Ctx,
  inc: IncidentRow,
  input: { kind: 'slack' | 'teams' | 'bridge' | 'ticket'; connectionId?: string | null; externalKey?: string | null },
  actor: { userId: string | null; name: string },
): Promise<void> {
  switch (input.kind) {
    case 'slack': {
      const link = await createIncidentChannel(ctx, inc, await pickConnection(ctx, 'slack', input.connectionId), actor);
      if (link.status === 'error') throw badRequest(`Slack: ${link.error ?? 'channel creation failed'}`);
      return;
    }
    case 'teams': {
      const link = await startTeamsCards(ctx, inc, await pickConnection(ctx, 'teams', input.connectionId));
      if (link.status === 'error') throw badRequest(`Teams: ${link.error ?? 'posting the card failed'}`);
      return;
    }
    case 'bridge':
      await openBridge(ctx, inc, await pickConnection(ctx, 'bridge', input.connectionId), actor);
      return;
    case 'ticket':
      if (!input.connectionId) throw badRequest('Pick a Jira or ServiceNow connection');
      await createIncidentTicket(ctx, inc, input.connectionId, actor, input.externalKey ?? undefined);
      return;
  }
}

export async function removeIncidentIntegration(ctx: Ctx, inc: IncidentRow, id: string, actor: { userId: string | null; name: string }): Promise<void> {
  const [link] = await ctx.db
    .select()
    .from(caseIncidentLinks)
    .where(and(eq(caseIncidentLinks.id, id), eq(caseIncidentLinks.incidentId, inc.id)));
  if (link) {
    let archived = link.status === 'archived';
    if (link.kind === 'slack' && link.externalId && link.status === 'active') {
      const row = await getConnection(ctx, link.connectionId).catch(() => null);
      if (row?.enabled) {
        await slack(openConnection(ctx, row), 'conversations.archive', { channel: link.externalId }).catch((err) => {
          if (!(err instanceof SlackError && ['already_archived', 'channel_not_found'].includes(err.code))) throw err;
        });
        archived = true;
      }
    }
    await ctx.db.delete(caseIncidentLinks).where(eq(caseIncidentLinks.id, link.id));
    // The timeline keeps the link as history, but pages stop pointing people at it.
    await ctx.db
      .update(incidentTimeline)
      .set({ meta: sql`${incidentTimeline.meta} || '{"removed": true}'::jsonb` })
      .where(and(eq(incidentTimeline.incidentId, inc.id), eq(incidentTimeline.key, `${link.kind}:${link.id}`)));
    await addTimeline(ctx.db, inc.id, {
      type: 'note',
      body: `${actor.name} removed ${link.kind === 'bridge' ? `the ${link.name} bridge` : link.kind === 'slack' ? `the Slack channel ${link.name}${archived ? ' (archived)' : ''}` : `Teams updates (${link.name})`}`,
      authorId: actor.userId,
      meta: { source: link.kind },
    });
    await touchIncident(ctx, inc.id);
    return;
  }
  const t = await deleteTicket(ctx, { incidentId: inc.id }, id).catch(() => null);
  if (!t) throw notFound('Integration');
  await addTimeline(ctx.db, inc.id, { type: 'note', body: `${actor.name} unlinked ticket ${t.externalKey}`, authorId: actor.userId, meta: { source: 'ticket' } });
  await touchIncident(ctx, inc.id);
}
