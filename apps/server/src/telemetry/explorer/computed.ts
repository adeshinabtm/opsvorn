// Rows of the computed on-call tables. Final shifts depend on rotation layers, restrictions and
// overrides, which only the on-call engine knows how to resolve, so the executor computes them here
// and sends them to the query as one JSON parameter (see computedBuild in catalog.ts).
import { asc } from 'drizzle-orm';
import { escalationPolicies, escalationSteps, services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { onCallAt } from '../../engine/oncall';
import { computeMany, loadSchedules, overridesFor, userDirectory, type UserInfo } from '../../oncall/common';
import type { ComputedRequest } from './compiler';
import { SqlError } from './lexer';

/** Rows of one computed table per query (a JSON parameter: keep it bounded). */
export const MAX_COMPUTED_ROWS = 50_000;

type Row = Record<string, string | number | null>;

const iso = (ms: number) => new Date(ms).toISOString();

function userCols(dir: Map<string, UserInfo>, id: string | null): Row {
  const u = id ? dir.get(id) : undefined;
  return { user_id: id, user_name: u?.name ?? (id ? 'Unknown user' : null), user_email: u?.email ?? null };
}

function tooMany(table: string): never {
  throw new SqlError(`${table} has more than ${MAX_COMPUTED_ROWS.toLocaleString('en-US')} rows in this range; narrow the time range`, 0);
}

async function shiftRows(ctx: Ctx, from: number, to: number, dir: Map<string, UserInfo>): Promise<Row[]> {
  if (to <= from) return [];
  const list = await loadSchedules(ctx);
  const computed = await computeMany(ctx, list, new Date(from), new Date(to));
  const out: Row[] = [];
  for (const s of list) {
    for (const shift of computed.get(s.id)?.final ?? []) {
      const start = Math.max(from, shift.start.getTime());
      const end = Math.min(to, shift.end.getTime());
      if (end <= start) continue;
      if (out.length >= MAX_COMPUTED_ROWS) tooMany('oncall_shifts');
      out.push({
        schedule_id: s.id,
        schedule_name: s.name,
        team: s.team ?? null,
        ...userCols(dir, shift.userId),
        start_at: iso(start),
        end_at: iso(end),
        hours: (end - start) / 3_600_000,
      });
    }
  }
  return out;
}

async function oncallNowRows(ctx: Ctx, at: number, dir: Map<string, UserInfo>): Promise<Row[]> {
  const [svcList, policies, steps] = await Promise.all([
    ctx.db.select({ id: services.id, name: services.name, policyId: services.escalationPolicyId }).from(services).orderBy(asc(services.name)),
    ctx.db.select({ id: escalationPolicies.id, name: escalationPolicies.name }).from(escalationPolicies),
    ctx.db.select().from(escalationSteps).orderBy(asc(escalationSteps.policyId), asc(escalationSteps.position)),
  ]);
  const policyName = new Map(policies.map((p) => [p.id, p.name]));
  const stepsOf = new Map<string, typeof steps>();
  for (const st of steps) stepsOf.set(st.policyId, [...(stepsOf.get(st.policyId) ?? []), st]);
  const scheduleIds = [...new Set(steps.flatMap((st) => st.targets.filter((t) => t.type === 'schedule').map((t) => t.id)))];
  const schedules = new Map((await loadSchedules(ctx, scheduleIds)).map((s) => [s.id, s]));
  const overrides = await overridesFor(ctx, [...schedules.keys()], new Date(at - 1000), new Date(at + 1000));
  const onCall = new Map<string, string[]>();
  for (const s of schedules.values()) {
    onCall.set(
      s.id,
      onCallAt(
        s,
        overrides.filter((o) => o.scheduleId === s.id),
        new Date(at),
      ),
    );
  }

  const out: Row[] = [];
  const push = (row: Row) => {
    if (out.length >= MAX_COMPUTED_ROWS) tooMany('oncall_now');
    out.push(row);
  };
  for (const svc of svcList) {
    if (!svc.policyId) continue;
    (stepsOf.get(svc.policyId) ?? []).forEach((st, i) => {
      const base: Row = { service_id: svc.id, service_name: svc.name, policy_id: svc.policyId, policy_name: policyName.get(svc.policyId!) ?? null, level: i + 1 };
      for (const t of st.targets) {
        if (t.type === 'user') push({ ...base, target_type: 'user', schedule_id: null, schedule_name: null, ...userCols(dir, t.id) });
        else if (t.type === 'schedule') {
          const s = schedules.get(t.id);
          const ids = onCall.get(t.id) ?? [];
          if (!ids.length) push({ ...base, target_type: 'schedule', schedule_id: t.id, schedule_name: s?.name ?? null, ...userCols(dir, null) });
          for (const uid of ids) push({ ...base, target_type: 'schedule', schedule_id: t.id, schedule_name: s?.name ?? null, ...userCols(dir, uid) });
        } else push({ ...base, target_type: t.type, schedule_id: null, schedule_name: null, ...userCols(dir, null) });
      }
    });
  }
  return out;
}

/** Fills the JSON parameter of every computed table the query reads. */
export async function fillComputed(ctx: Ctx, list: ComputedRequest[]): Promise<void> {
  if (!list.length) return;
  const dir = await userDirectory(ctx);
  const cache = new Map<string, string>();
  for (const r of list) {
    const key = `${r.kind}:${r.from}:${r.to}`;
    let json = cache.get(key);
    if (json === undefined) {
      json = JSON.stringify(r.kind === 'oncall_shifts' ? await shiftRows(ctx, r.from, r.to, dir) : await oncallNowRows(ctx, r.from, dir));
      cache.set(key, json);
    }
    r.param.v = json;
  }
}
