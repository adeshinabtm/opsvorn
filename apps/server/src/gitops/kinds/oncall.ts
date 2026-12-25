import { z } from 'zod';
import { zEmail, zPassword, zTimezone } from '../../api/auth';
import { zRole } from '../../api/helpers';
import { registerResourceKind, type KindContext } from '../registry';
import type { PathSeg } from '../util';
import { ids, iso, MASK, names, omit, refId, refName, zDisplay, zIso, zRef, zTz } from './common';

// ---------------------------------------------------------------- User

const userSpec = z.strictObject({
  email: zEmail.optional().describe('Login email (defaults to metadata.name); cannot be changed'),
  name: z.string().trim().min(1).max(100),
  role: zRole.optional(),
  timezone: zTimezone.optional(),
  password: zPassword.optional().describe('Initial password; use a secretRef. Only sent when it changes.'),
});
type UserSpec = z.infer<typeof userSpec>;

registerResourceKind<UserSpec, any>({
  kind: 'User',
  plural: 'users',
  category: 'On-call',
  description: 'People who can sign in, be on call and receive pages.',
  nameField: 'email',
  displayName: (s) => s.name,
  schema: userSpec,
  dependsOn: [],
  readRole: 'viewer',
  writeRole: 'admin',
  immutable: ['email'],
  example: { email: 'alice@example.com', name: 'Alice Example', role: 'responder', timezone: 'Europe/London' },
  secretPaths: (s) => (s.password !== undefined ? [['password']] : []),
  list: (k) => k.io.get('/users'),
  idOf: (u) => u.id,
  nameOf: (u) => u.email,
  displayOf: (u) => u.name,
  aliasesOf: (u) => [u.name],
  toSpec: (u) => ({ email: u.email, name: u.name, role: u.role, timezone: u.timezone }),
  create: async (k, spec) => {
    const res = await k.io.post('/users', { ...omit(spec, spec.password === MASK ? ['password'] : []), invite: true });
    if (res.invite && !res.invite.emailed) k.warn(`User ${spec.email} was created, but the invitation could not be emailed: ${res.invite.error}. Share the link from "Resend invitation" under Team → Members`);
    return res.user.id;
  },
  update: async (k, id, spec, _live, info) => {
    const body = omit(spec, ['email', 'password']);
    if (spec.password && spec.password !== MASK && info.changedSecrets.has('password')) body.password = spec.password;
    await k.io.patch(`/users/${id}`, body);
  },
  remove: async (k, id) => {
    await k.io.del(`/users/${id}`);
  },
});

// ---------------------------------------------------------------- Schedule

const HM = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const restrictionSpec = z.strictObject({
  daysOfWeek: z.array(z.number().int().min(1).max(7)).min(1).max(7).describe('1 = Monday … 7 = Sunday'),
  startTime: z.string().regex(HM, 'HH:MM'),
  endTime: z.string().regex(HM, 'HH:MM'),
});
const layerSpec = z.strictObject({
  name: z.string().trim().min(1).max(100),
  rotationType: z.enum(['hourly', 'daily', 'weekly']),
  shiftLength: z.number().int().min(1).max(365).optional().describe('Shift length in rotation units (default 1)'),
  startAt: zIso.describe('When the rotation starts (hand-off time)'),
  activeFrom: zIso.optional().describe('Optional start of coverage, without resetting the rotation'),
  activeUntil: zIso.optional().describe('Optional exclusive end of coverage'),
  participants: z.array(zRef).max(100).describe('Users (email or metadata.name) in rotation order'),
  restrictions: z.array(restrictionSpec).max(20).optional().describe('Only on call during these windows'),
});
const scheduleSpec = z.strictObject({
  name: zDisplay.optional(),
  description: z.string().max(2000).optional(),
  timezone: zTz,
  layers: z.array(layerSpec).max(20).optional().describe('Rotation layers; later layers take precedence'),
});
type ScheduleSpec = z.infer<typeof scheduleSpec>;
type LayerSpec = z.infer<typeof layerSpec>;

const normLayer = (l: LayerSpec): LayerSpec => ({
  name: l.name,
  rotationType: l.rotationType,
  shiftLength: l.shiftLength ?? 1,
  startAt: iso(l.startAt)!,
  ...(l.activeFrom ? { activeFrom: iso(l.activeFrom)! } : {}),
  ...(l.activeUntil ? { activeUntil: iso(l.activeUntil)! } : {}),
  participants: l.participants,
  ...(l.restrictions?.length ? { restrictions: l.restrictions.map((r) => ({ daysOfWeek: [...r.daysOfWeek].sort(), startTime: r.startTime, endTime: r.endTime })) } : {}),
});

function scheduleBody(k: KindContext, s: ScheduleSpec, live: any | null) {
  const liveIds = new Map<string, string>((live?.layers ?? []).map((l: any) => [l.name, l.id]));
  return {
    ...omit(s, ['layers']),
    ...(s.layers
      ? {
          layers: s.layers.map((l) => ({
            ...(liveIds.has(l.name) ? { id: liveIds.get(l.name) } : {}),
            ...l,
            shiftLength: l.shiftLength ?? 1,
            participants: ids(k, 'User', l.participants),
          })),
        }
      : {}),
  };
}

registerResourceKind<ScheduleSpec, any>({
  kind: 'Schedule',
  plural: 'schedules',
  category: 'On-call',
  description: 'On-call schedules made of rotation layers with optional time restrictions.',
  nameField: 'name',
  schema: scheduleSpec,
  dependsOn: ['User'],
  readRole: 'viewer',
  writeRole: 'admin',
  example: {
    name: 'Primary on-call',
    timezone: 'Europe/London',
    layers: [{ name: 'Weekly', rotationType: 'weekly', shiftLength: 1, startAt: '2026-01-05T09:00:00Z', participants: ['alice@example.com', 'bob@example.com'] }],
  },
  references: (s) => (s.layers ?? []).flatMap((l, li) => l.participants.map((_, i) => ({ kind: 'User', path: ['layers', li, 'participants', i] as PathSeg[] }))),
  normalize: (s) => (s.layers ? { ...s, layers: s.layers.map(normLayer) } : s),
  list: (k) => k.io.get('/schedules'),
  idOf: (s) => s.id,
  nameOf: (s) => s.name,
  toSpec: (s, k) => ({
    name: s.name,
    description: s.description,
    timezone: s.timezone,
    layers: (s.layers ?? []).map((l: any) =>
      normLayer({
        name: l.name,
        rotationType: l.rotationType,
        shiftLength: l.shiftLength,
        startAt: l.startAt,
        activeFrom: l.activeFrom,
        activeUntil: l.activeUntil,
        participants: names(k, 'User', l.participants),
        restrictions: l.restrictions,
      }),
    ),
  }),
  create: async (k, spec) => (await k.io.post('/schedules', scheduleBody(k, spec, null))).id,
  update: async (k, id, spec, live) => {
    await k.io.patch(`/schedules/${id}`, scheduleBody(k, spec, live));
  },
  remove: async (k, id) => {
    await k.io.del(`/schedules/${id}`);
  },
});

// ---------------------------------------------------------------- EscalationPolicy

const TARGET_KIND = { user: 'User', schedule: 'Schedule', channel: 'NotificationChannel' } as const;
type TargetType = keyof typeof TARGET_KIND;
const targetSpec = z.union([
  z.strictObject({ user: zRef.describe('User email or metadata.name') }),
  z.strictObject({ schedule: zRef.describe('Schedule name') }),
  z.strictObject({ channel: zRef.describe('Notification channel name') }),
]);
const policySpec = z.strictObject({
  name: zDisplay.optional(),
  description: z.string().max(2000).optional(),
  repeat: z.number().int().min(0).max(20).optional().describe('How many times to repeat the whole policy if nobody acknowledges'),
  steps: z
    .array(
      z.strictObject({
        delayMinutes: z.number().int().min(1).max(1440).describe('Minutes before escalating to the next step'),
        targets: z.array(targetSpec).max(20),
      }),
    )
    .max(20)
    .optional(),
});
type PolicySpec = z.infer<typeof policySpec>;
type TargetSpec = z.infer<typeof targetSpec>;

const targetType = (t: TargetSpec) => Object.keys(t)[0] as TargetType;

const policyBody = (k: KindContext, s: PolicySpec) => ({
  ...omit(s, ['steps']),
  steps: (s.steps ?? []).map((st) => ({
    delayMinutes: st.delayMinutes,
    targets: st.targets.map((t) => {
      const type = targetType(t);
      return { type, id: k.refs.idOf(TARGET_KIND[type], (t as Record<string, string>)[type]!) };
    }),
  })),
});

registerResourceKind<PolicySpec, any>({
  kind: 'EscalationPolicy',
  plural: 'escalation-policies',
  category: 'On-call',
  description: 'Who gets paged, in which order, and how long to wait between steps.',
  nameField: 'name',
  schema: policySpec,
  dependsOn: ['User', 'Schedule', 'NotificationChannel'],
  readRole: 'viewer',
  writeRole: 'admin',
  example: {
    name: 'Payments escalation',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ schedule: 'primary-on-call' }] },
      { delayMinutes: 15, targets: [{ user: 'alice@example.com' }, { channel: 'ops-slack' }] },
    ],
  },
  references: (s) =>
    (s.steps ?? []).flatMap((st, si) =>
      st.targets.map((t, ti) => {
        const type = targetType(t);
        return { kind: TARGET_KIND[type], path: ['steps', si, 'targets', ti, type] as PathSeg[] };
      }),
    ),
  list: (k) => k.io.get('/escalation-policies'),
  idOf: (p) => p.id,
  nameOf: (p) => p.name,
  toSpec: (p, k) => ({
    name: p.name,
    description: p.description,
    repeat: p.repeat,
    steps: [...(p.steps ?? [])]
      .sort((a: any, b: any) => a.position - b.position)
      .map((st: any) => ({
        delayMinutes: st.delayMinutes,
        targets: (st.targets ?? [])
          .filter((t: any) => t.type in TARGET_KIND)
          .map((t: any) => ({ [t.type]: k.refs.nameOf(TARGET_KIND[t.type as TargetType], t.id) }) as TargetSpec),
      })),
  }),
  create: async (k, spec) => (await k.io.post('/escalation-policies', policyBody(k, spec))).id,
  update: async (k, id, spec) => {
    await k.io.put(`/escalation-policies/${id}`, policyBody(k, spec));
  },
  remove: async (k, id) => {
    await k.io.del(`/escalation-policies/${id}`);
  },
});

// ---------------------------------------------------------------- Service

const serviceSpec = z.strictObject({
  name: zDisplay.optional(),
  description: z.string().max(2000).optional(),
  escalationPolicy: zRef.nullable().optional().describe('Escalation policy that is paged for this service'),
});
type ServiceSpec = z.infer<typeof serviceSpec>;

const serviceBody = (k: KindContext, s: ServiceSpec) => ({
  ...omit(s, ['escalationPolicy']),
  ...(s.escalationPolicy !== undefined ? { escalationPolicyId: refId(k, 'EscalationPolicy', s.escalationPolicy) } : {}),
});

registerResourceKind<ServiceSpec, any>({
  kind: 'Service',
  plural: 'services',
  category: 'On-call',
  description: 'Services own monitors and alerts and page through an escalation policy.',
  nameField: 'name',
  schema: serviceSpec,
  dependsOn: ['EscalationPolicy'],
  readRole: 'viewer',
  writeRole: 'admin',
  example: { name: 'Checkout', description: 'Customer checkout and payments', escalationPolicy: 'payments-escalation' },
  references: (s) => (s.escalationPolicy ? [{ kind: 'EscalationPolicy', path: ['escalationPolicy'] as PathSeg[] }] : []),
  list: (k) => k.io.get('/services'),
  idOf: (s) => s.id,
  nameOf: (s) => s.name,
  toSpec: (s, k) => ({ name: s.name, description: s.description, escalationPolicy: refName(k, 'EscalationPolicy', s.escalationPolicyId) }),
  create: async (k, spec) => (await k.io.post('/services', serviceBody(k, spec))).id,
  update: async (k, id, spec) => {
    await k.io.patch(`/services/${id}`, serviceBody(k, spec));
  },
  remove: async (k, id) => {
    await k.io.del(`/services/${id}`);
  },
});
