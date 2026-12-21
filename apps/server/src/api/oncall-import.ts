import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assertPermission, requireRole } from '../auth';
import { escalationPolicies, escalationSteps, scheduleOverrides, schedules, services, users } from '../db/schema';
import { computeSchedule } from '../engine/oncall';
import { sha256, signToken, verifyToken } from '../lib/crypto';
import { badRequest, conflict, forbidden } from '../lib/util';
import { DAY } from '../oncall/common';
import type { ImportedSetup, OncallPreview, OncallSetup } from '../shared/oncall-import';
import { audit, parse, zId, type Routes } from './helpers';
import { policySchema } from './policies';
import { layerSchema, overrideSchema, scheduleSchema } from './schedules';
import { serviceSchema } from './services';

const layer = layerSchema.safeExtend({ id: z.never().optional(), shadow: z.never().optional(), participants: z.array(zId).min(1).max(100) }).strict();
const override = overrideSchema.safeExtend({ replacesUserId: zId.optional(), source: z.never().optional(), note: z.never().optional() }).strict();
const schedule = scheduleSchema.pick({ name: true, timezone: true }).extend({
  layers: z.array(layer).min(1).max(20),
  overrides: z.array(override).max(500),
}).strict();
const target = z.union([z.strictObject({ user: zId }), z.strictObject({ schedule: schedule.shape.name })]);
const step = policySchema.shape.steps.unwrap().element.extend({ targets: z.array(target).min(1).max(20) }).strict();
const policy = z.strictObject({ name: policySchema.shape.name, repeat: policySchema.shape.repeat.unwrap(), steps: z.array(step).min(1).max(20) });
const service = z.strictObject({ name: serviceSchema.shape.name, escalationPolicy: policy.shape.name });
const setupSchema = z.strictObject({
  schedules: z.array(schedule).max(50),
  policies: z.array(policy).max(50),
  services: z.array(service).max(200),
});
const previewBody = z.strictObject({ source: z.enum(['pagerduty', 'opsgenie', 'datadog', 'portable']), setup: setupSchema, token: z.never().optional() });
const applyBody = previewBody.extend({ token: z.string().max(1000) });

function assertNew(label: string, requested: { name: string }[], existing: { name: string }[]) {
  const key = (name: string) => name.trim().normalize('NFKC').toLowerCase();
  const taken = new Set(existing.map((item) => key(item.name)));
  for (const { name } of requested) {
    if (taken.has(key(name))) throw conflict(`${label} "${name}" already exists or is repeated in this import. Nothing was changed.`);
    taken.add(key(name));
  }
}

function checkReferences(setup: OncallSetup) {
  if (!setup.schedules.length && !setup.policies.length) throw badRequest('Include a schedule or policy.');
  const ids = new Set<string>();
  for (const s of setup.schedules) {
    for (const l of s.layers) for (const id of l.participants) ids.add(id);
    const lastEnd = new Map<string, number>();
    for (const o of [...s.overrides].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt))) {
      ids.add(o.userId);
      if (o.replacesUserId) ids.add(o.replacesUserId);
      if (o.type !== 'replace') continue;
      const key = o.replacesUserId ?? '*';
      if ((lastEnd.get(key) ?? -Infinity) > Date.parse(o.startAt)) throw badRequest(`Conflicting replacements on "${s.name}". Split overlapping overrides first.`);
      lastEnd.set(key, Date.parse(o.endAt));
    }
  }
  for (const p of setup.policies) {
    for (const t of p.steps.flatMap((s) => s.targets)) {
      if ('user' in t) ids.add(t.user);
      else if (!setup.schedules.some((s) => s.name === t.schedule)) throw badRequest(`Include schedule "${t.schedule}" in the same import as "${p.name}".`);
    }
  }
  for (const s of setup.services) {
    if (!setup.policies.some((p) => p.name === s.escalationPolicy)) throw badRequest(`Include policy "${s.escalationPolicy}" for service "${s.name}".`);
  }
  if (ids.size > 500) throw badRequest('Import at most 500 responders at once.');
  return [...ids];
}

export const oncallImportRoutes: Routes = (app, { ctx }) => {
  for (const mode of ['preview', 'apply'] as const) {
    app.post(`/oncall/import/${mode}`, { preHandler: requireRole(ctx, 'admin'), bodyLimit: 2_000_000 }, async (req) => {
      const actor = req.user!;
      assertPermission(actor, 'oncall.write');
      assertPermission(actor, 'users.read');
      if (actor.teamId) throw forbidden('Use a workspace administrator account for imports.');
      const body = mode === 'apply' ? parse(applyBody, req.body) : parse(previewBody, req.body);
      const { setup, source } = body;
      const ids = checkReferences(setup);
      return ctx.db.transaction(async (tx): Promise<OncallPreview | ImportedSetup> => {
        // These names are not unique in the legacy schema. Serialize the check and inserts across instances.
        if (mode === 'apply') await tx.execute(sql`LOCK TABLE ${schedules}, ${escalationPolicies}, ${services} IN SHARE ROW EXCLUSIVE MODE`);
        assertNew('Schedule', setup.schedules, await tx.select({ name: schedules.name }).from(schedules));
        assertNew('Policy', setup.policies, await tx.select({ name: escalationPolicies.name }).from(escalationPolicies));
        assertNew('Service', setup.services, await tx.select({ name: services.name }).from(services));
        const members = await tx.select({ id: users.id, name: users.name, email: users.email }).from(users)
          .where(and(inArray(users.id, ids), eq(users.kind, 'human'), isNull(users.deactivatedAt), inArray(users.role, ['owner', 'admin', 'responder'])))
          .orderBy(asc(users.id)).for('share');
        if (members.length !== ids.length) throw badRequest('Match every person to an active human responder, admin or owner.');
        const digest = sha256(JSON.stringify({ source, setup, members }));
        const now = new Date();
        const prepared = setup.schedules.map((s) => ({
          ...s,
          layers: s.layers.map((l) => ({ ...l, id: randomUUID(), startAt: new Date(l.startAt).toISOString() })),
          overrides: s.overrides.map((o) => ({ ...o, replacesUserId: o.replacesUserId ?? null, startAt: new Date(o.startAt), endAt: new Date(o.endAt) })),
        }));
        if (mode === 'preview') {
          const coverage = prepared.map((s) => {
            const { segments, gaps } = computeSchedule(s, s.overrides, now, new Date(now.getTime() + 7 * DAY));
            return { name: s.name, onCall: segments[0]?.userIds ?? [], gaps: gaps.length };
          });
          const token = signToken({ kind: 'oncall-import', actor: actor.id, digest, exp: Math.floor(now.getTime() / 1000) + 900 }, ctx.secret);
          return { token, members, coverage };
        }
        const review = body.token && verifyToken<{ kind: string; actor: string; digest: string; exp: number }>(body.token, ctx.secret);
        if (!review || review.kind !== 'oncall-import' || review.actor !== actor.id || review.digest !== digest) throw conflict('This preview expired or changed. Review the import again.');

        const created: ImportedSetup = { schedules: [], policies: [], services: [] };
        const scheduleIds = new Map<string, string>(), policyIds = new Map<string, string>();
        for (const { name, timezone, layers, overrides } of prepared) {
          const id = randomUUID();
          await tx.insert(schedules).values({ id, name, timezone, layers, handoffReports: false, coverageAlerts: false });
          if (overrides.length) await tx.insert(scheduleOverrides).values(overrides.map((o) => ({ ...o, scheduleId: id, createdBy: actor.id, source: 'import' })));
          scheduleIds.set(name, id);
          created.schedules.push({ id, name });
        }
        for (const { name, repeat, steps } of setup.policies) {
          const id = randomUUID();
          await tx.insert(escalationPolicies).values({ id, name, repeat });
          await tx.insert(escalationSteps).values(steps.map((s, position) => ({
            policyId: id, position, delayMinutes: s.delayMinutes,
            targets: s.targets.map((t) => 'user' in t ? { type: 'user' as const, id: t.user } : { type: 'schedule' as const, id: scheduleIds.get(t.schedule)! }),
          })));
          policyIds.set(name, id);
          created.policies.push({ id, name });
        }
        for (const { name, escalationPolicy } of setup.services) {
          const id = randomUUID();
          await tx.insert(services).values({ id, name, escalationPolicyId: policyIds.get(escalationPolicy)! });
          created.services.push({ id, name });
        }
        await audit({ ...ctx, db: tx }, req, 'oncall.import', 'oncall', null, {
          source, schedules: created.schedules.map((s) => s.id), policies: created.policies.map((p) => p.id), services: created.services.map((s) => s.id),
        });
        return created;
      });
    });
  }
};
