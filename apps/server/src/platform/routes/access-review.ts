// Access review for admins: seats, 2FA and SSO adoption, API key hygiene, sessions, teams and audit
// activity. It also reports 30-day ingest and storage per product, built before /usage moved to the
// metering area (left here so the two can be reconciled).
import { and, count, eq, gte, isNotNull, isNull, sql } from 'drizzle-orm';
import { requirePermission } from '../../auth';
import { apiKeys, auditLog, sessions, ssoIdentities, teamMembers, teams, telemetryUsage, userMfa, users } from '../../db/schema';
import { rows, type Routes } from '../../api/helpers';

const DAY_MS = 86_400_000;

/** Storage grouping: the first matching pattern names the product a table belongs to. */
const PRODUCTS: Array<[RegExp, string]> = [
  [/^(users|api_keys|sessions|sso_|scim_|teams?$|team_|custom_roles|user_mfa|audit_|settings$)/, 'Platform & identity'],
  [/^(monitor|check_results|locations|maintenance_windows|synthetic|browser|ssl|cert|load_test|loadtest|rpa)/, 'Synthetics & uptime'],
  [/^(alert|notification|escalation|schedule|services$|integration_keys|contact_methods|channels|oncall|on_call|paging|heartbeat)/, 'Alerting & on-call'],
  [/^(incident|status_page|postmortem)/, 'Incidents & status pages'],
  [/^metric/, 'Metrics'],
  [/^log/, 'Logs'],
  [/^(spans?$|span_|apm_|error_|trace|service_definitions|change_events|profil)/, 'APM & errors'],
  [/^rum_/, 'Real user monitoring'],
  [/^(hosts?$|cloud_|container|process|network|infra)/, 'Infrastructure'],
  [/^llm_/, 'LLM observability'],
  [/^(dashboards?|insight|slos?$|notebook|saved_|report)/, 'Dashboards & insights'],
  [/^(telemetry_usage|ingest_keys|scrape_targets)/, 'Ingest'],
];

const productOf = (table: string) => PRODUCTS.find(([re]) => re.test(table))?.[1] ?? 'Other';

export const accessReviewRoutes: Routes = (app, { ctx }) => {
  app.get('/access-review', { preHandler: requirePermission(ctx, 'settings.read') }, async () => {
    const now = Date.now();
    const since30 = new Date(now - 30 * DAY_MS);
    const in14 = new Date(now + 14 * DAY_MS);

    const [seatRows, mfa, linked, keys, sessionRows, teamRows, auditDays, auditTotal, ingest, storage] = await Promise.all([
      ctx.db
        // The 30-day cutoff is a bound parameter, so it is counted with a filter: grouping by it would not match the select list.
        .select({ kind: users.kind, role: users.role, source: users.source, custom: sql<boolean>`${users.customRoleId} is not null`, active: sql<boolean>`${users.deactivatedAt} is null`, recent: sql<number>`count(*) filter (where ${users.lastLoginAt} >= ${since30})::int`, n: count() })
        .from(users)
        .groupBy(users.kind, users.role, users.source, sql`${users.customRoleId} is not null`, sql`${users.deactivatedAt} is null`),
      ctx.db.select({ n: count() }).from(userMfa).innerJoin(users, eq(users.id, userMfa.userId)).where(and(isNotNull(userMfa.enabledAt), isNull(users.deactivatedAt))),
      ctx.db.select({ n: sql<number>`count(distinct ${ssoIdentities.userId})::int` }).from(ssoIdentities),
      ctx.db
        .select({
          total: count(),
          scoped: sql<number>`count(*) filter (where ${apiKeys.scopes} is not null)::int`,
          team: sql<number>`count(*) filter (where ${apiKeys.teamId} is not null)::int`,
          service: sql<number>`count(*) filter (where ${users.kind} = 'service')::int`,
          expiringSoon: sql<number>`count(*) filter (where ${apiKeys.expiresAt} > now() and ${apiKeys.expiresAt} <= ${in14})::int`,
          expired: sql<number>`count(*) filter (where ${apiKeys.expiresAt} <= now())::int`,
          unused: sql<number>`count(*) filter (where ${apiKeys.lastUsedAt} is null or ${apiKeys.lastUsedAt} < ${since30})::int`,
          restricted: sql<number>`count(*) filter (where jsonb_array_length(${apiKeys.ipAllowlist}) > 0)::int`,
        })
        .from(apiKeys)
        .innerJoin(users, eq(users.id, apiKeys.userId)),
      ctx.db
        .select({
          active: count(),
          sso: sql<number>`count(*) filter (where ${sessions.method} = 'sso')::int`,
          mfa: sql<number>`count(*) filter (where ${sessions.mfa})::int`,
          weak: sql<number>`count(*) filter (where ${sessions.method} <> 'sso' and not ${sessions.mfa})::int`,
          people: sql<number>`count(distinct ${sessions.userId})::int`,
        })
        .from(sessions)
        .where(sql`${sessions.expiresAt} > now()`),
      ctx.db
        .select({
          total: count(),
          scim: sql<number>`count(*) filter (where ${teams.source} = 'scim')::int`,
          empty: sql<number>`count(*) filter (where not exists (select 1 from ${teamMembers} where ${teamMembers.teamId} = ${teams.id}))::int`,
        })
        .from(teams),
      ctx.db
        .select({ day: sql<string>`to_char(date_trunc('day', ${auditLog.createdAt} at time zone 'UTC'), 'YYYY-MM-DD')`, n: count() })
        .from(auditLog)
        .where(gte(auditLog.createdAt, since30))
        .groupBy(sql`date_trunc('day', ${auditLog.createdAt} at time zone 'UTC')`)
        .orderBy(sql`date_trunc('day', ${auditLog.createdAt} at time zone 'UTC')`),
      ctx.db.select({ n: count() }).from(auditLog),
      ctx.db
        .select({ signal: telemetryUsage.signal, count: sql<number>`coalesce(sum(${telemetryUsage.count}), 0)::float8`, bytes: sql<number>`coalesce(sum(${telemetryUsage.bytes}), 0)::float8` })
        .from(telemetryUsage)
        .where(gte(telemetryUsage.hour, since30))
        .groupBy(telemetryUsage.signal),
      ctx.db.execute(sql`
        select c.relname as "table", pg_total_relation_size(c.oid) as bytes, greatest(c.reltuples, 0)::bigint as rows
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = current_schema() and c.relkind = 'r' and c.relname not like '__drizzle%'
      `),
    ]);

    const seats = { total: 0, people: 0, serviceAccounts: 0, deactivated: 0, activeLast30d: 0, byRole: {} as Record<string, number>, bySource: {} as Record<string, number> };
    for (const r of seatRows) {
      const n = Number(r.n);
      if (r.kind === 'service') {
        if (r.active) seats.serviceAccounts += n;
        continue;
      }
      if (!r.active) {
        seats.deactivated += n;
        continue;
      }
      seats.people += n;
      seats.activeLast30d += Number(r.recent);
      const role = r.custom ? 'custom' : r.role;
      seats.byRole[role] = (seats.byRole[role] ?? 0) + n;
      seats.bySource[r.source] = (seats.bySource[r.source] ?? 0) + n;
    }
    seats.total = seats.people + seats.serviceAccounts;

    const byDay = new Map(auditDays.map((d) => [d.day, Number(d.n)]));
    const days: Array<{ day: string; count: number }> = [];
    for (let i = 29; i >= 0; i--) {
      const day = new Date(now - i * DAY_MS).toISOString().slice(0, 10);
      days.push({ day, count: byDay.get(day) ?? 0 });
    }

    const tables = rows<{ table: string; bytes: string | number; rows: string | number }>(storage).map((t) => ({ table: t.table, bytes: Number(t.bytes), rows: Number(t.rows) }));
    const products = new Map<string, { product: string; bytes: number; rows: number; tables: typeof tables }>();
    for (const t of tables) {
      const name = productOf(t.table);
      const p = products.get(name) ?? { product: name, bytes: 0, rows: 0, tables: [] };
      p.bytes += t.bytes;
      p.rows += t.rows;
      p.tables.push(t);
      products.set(name, p);
    }
    const productList = [...products.values()]
      .map((p) => ({ ...p, tables: p.tables.sort((a, b) => b.bytes - a.bytes).slice(0, 8) }))
      .sort((a, b) => b.bytes - a.bytes);

    const k = keys[0];
    const s = sessionRows[0];
    const t = teamRows[0];
    return {
      generatedAt: new Date(now).toISOString(),
      seats: { ...seats, mfaEnabled: Number(mfa[0]?.n ?? 0), ssoLinked: Number(linked[0]?.n ?? 0) },
      apiKeys: {
        total: Number(k?.total ?? 0),
        scoped: Number(k?.scoped ?? 0),
        team: Number(k?.team ?? 0),
        serviceAccount: Number(k?.service ?? 0),
        expiringSoon: Number(k?.expiringSoon ?? 0),
        expired: Number(k?.expired ?? 0),
        unused30d: Number(k?.unused ?? 0),
        ipRestricted: Number(k?.restricted ?? 0),
      },
      sessions: { active: Number(s?.active ?? 0), sso: Number(s?.sso ?? 0), mfa: Number(s?.mfa ?? 0), weak: Number(s?.weak ?? 0), people: Number(s?.people ?? 0) },
      teams: { total: Number(t?.total ?? 0), scim: Number(t?.scim ?? 0), empty: Number(t?.empty ?? 0) },
      audit: { total: Number(auditTotal[0]?.n ?? 0), days },
      ingest: ingest.map((i) => ({ signal: i.signal, count: Number(i.count), bytes: Number(i.bytes) })).sort((a, b) => b.bytes - a.bytes),
      storage: { totalBytes: productList.reduce((sum, p) => sum + p.bytes, 0), products: productList },
    };
  });
};
