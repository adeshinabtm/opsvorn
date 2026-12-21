// Teams for "my team first" ranking and team filters. The default source uses real team membership
// when a `teams`/`team_members` table exists (the platform area), and otherwise derives teams from
// `team:<handle>` tags, service definitions and each user's own team list (search_user_prefs).
import { eq, sql } from 'drizzle-orm';
import type { Ctx } from '../engine/context';
import { searchUserPrefs } from '../db/schema';
import { query, tableExists } from './db';
import { customTeamSource } from './registry';
import type { SearchTeam, SearchTeamSource } from './types';

const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function normalizeHandle(raw: string): string | null {
  const h = raw.trim().toLowerCase().replace(/^@/, '').replace(/\s+/g, '-');
  return HANDLE_RE.test(h) ? h : null;
}

/** Team handles from `team:<handle>` tags (string list) or a `team` key (key/value tags). */
export function ownersFromTags(tags: string[] | Record<string, string> | null | undefined): string[] {
  if (!tags) return [];
  const out = new Set<string>();
  if (Array.isArray(tags)) {
    for (const t of tags) {
      const m = /^team[:=](.+)$/i.exec(t.trim());
      const h = m ? normalizeHandle(m[1]!) : null;
      if (h) out.add(h);
    }
  } else {
    const v = tags.team ?? tags.Team;
    const h = v ? normalizeHandle(v) : null;
    if (h) out.add(h);
  }
  return [...out];
}

/** Whether the platform area's teams tables exist. */
export async function hasPlatformTeams(ctx: Ctx): Promise<boolean> {
  return (await tableExists(ctx, 'teams')) && (await tableExists(ctx, 'team_members'));
}

async function prefTeams(ctx: Ctx, userId: string): Promise<string[]> {
  const [row] = await ctx.db.select({ teams: searchUserPrefs.teams }).from(searchUserPrefs).where(eq(searchUserPrefs.userId, userId));
  return row?.teams ?? [];
}

export const defaultTeamSource: SearchTeamSource = {
  /** Real memberships when the platform team model exists, otherwise the teams users picked themselves. */
  async teamsOf(ctx, userId) {
    if (!(await hasPlatformTeams(ctx))) return prefTeams(ctx, userId);
    const rows = await query<{ handle: string }>(ctx, sql`select t.handle from teams t join team_members m on m.team_id = t.id where m.user_id = ${userId}`);
    return [...new Set(rows.map((r) => r.handle))];
  },
  async listTeams(ctx) {
    const teams = new Map<string, SearchTeam>();
    if (await hasPlatformTeams(ctx)) {
      const rows = await query<{ id: string; handle: string; name: string; members: number }>(
        ctx,
        sql`select t.id, t.handle, t.name, (select count(*)::int from team_members m where m.team_id = t.id) as members from teams t order by t.name limit 500`,
      );
      for (const r of rows) teams.set(r.handle, { handle: r.handle, name: r.name, url: `/users?tab=teams&team=${r.id}`, members: Number(r.members) });
    }
    const rows = await query<{ handle: string }>(
      ctx,
      sql`
        select distinct lower(h) as handle from (
          select team as h from service_definitions where team is not null and team <> ''
          union all select substr(t, 6) from monitors, jsonb_array_elements_text(monitors.tags) as t where t ilike 'team:%'
          union all select substr(t, 6) from dashboards, jsonb_array_elements_text(dashboards.tags) as t where t ilike 'team:%'
          union all select substr(t, 6) from incidents, jsonb_array_elements_text(incidents.tags) as t where t ilike 'team:%'
          union all select t from search_user_prefs, jsonb_array_elements_text(search_user_prefs.teams) as t
        ) s limit 500`,
    );
    const members = new Map<string, number>();
    for (const r of await query<{ handle: string; n: number }>(
      ctx,
      sql`select lower(t) as handle, count(*)::int as n from search_user_prefs, jsonb_array_elements_text(search_user_prefs.teams) as t group by 1`,
    )) {
      members.set(r.handle, Number(r.n));
    }
    for (const r of rows) {
      const h = normalizeHandle(r.handle);
      if (!h || teams.has(h)) continue;
      teams.set(h, { handle: h, name: h, members: members.get(h) ?? 0 });
    }
    return [...teams.values()].sort((a, b) => a.name.localeCompare(b.name));
  },
};

export function teamSource(): SearchTeamSource {
  return customTeamSource() ?? defaultTeamSource;
}
