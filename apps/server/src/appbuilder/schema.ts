// Validation of app definitions and API bodies. Structure is checked by zod; every free-form value
// (props, inputs, state) must also be plain JSON of bounded depth without prototype keys.
import { z } from 'zod';
import { zId } from '../api/helpers';
import { badRequest } from '../lib/util';
import { APP_LIMITS, QUERY_TRIGGERS, type AppAccess, type AppDefinition, type AppEventAction } from '../shared/appbuilder';
import { BLOCKED_KEYS, EXPR_LIMITS } from '../shared/appbuilder-expr';
import { formatZodError } from '../checks';

export const zAppRole = z.enum(['owner', 'admin', 'responder', 'viewer']);
const zName = z.string().min(1).max(APP_LIMITS.idLength);
const zTemplate = z.string().max(EXPR_LIMITS.template);
const zWhen = z.string().max(EXPR_LIMITS.length).optional();

export const zEventAction: z.ZodType<AppEventAction> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('run'), query: zName, onSuccess: z.array(zEventAction).max(APP_LIMITS.actions).optional(), onFailure: z.array(zEventAction).max(APP_LIMITS.actions).optional(), when: zWhen }),
    z.object({ type: z.literal('refresh'), queries: z.array(zName).max(APP_LIMITS.queries), when: zWhen }),
    z.object({ type: z.literal('setState'), key: zName, value: z.unknown(), when: zWhen }),
    z.object({ type: z.literal('setValue'), component: zName, value: z.unknown(), when: zWhen }),
    z.object({ type: z.literal('toast'), message: zTemplate, tone: z.enum(['info', 'success', 'warning', 'danger']).optional(), when: zWhen }),
    z.object({ type: z.literal('openModal'), modal: zName, when: zWhen }),
    z.object({ type: z.literal('closeModal'), modal: zName, when: zWhen }),
    z.object({
      type: z.literal('navigate'),
      app: z.string().max(200).optional(),
      path: z.string().max(2000).optional(),
      params: z.record(z.string().max(64), z.string().max(2000)).optional(),
      when: zWhen,
    }),
    z.object({ type: z.literal('openUrl'), url: zTemplate, newTab: z.boolean().optional(), when: zWhen }),
    z.object({ type: z.literal('resetForm'), form: zName, when: zWhen }),
    z.object({ type: z.literal('copy'), text: zTemplate, when: zWhen }),
  ]),
) as unknown as z.ZodType<AppEventAction>;

const zActions = z.array(zEventAction).max(APP_LIMITS.actions);

const zLayout = z.object({
  x: z.number().int().min(0).max(11),
  y: z.number().int().min(0).max(APP_LIMITS.maxY),
  w: z.number().int().min(1).max(12),
  h: z.number().int().min(1).max(APP_LIMITS.maxH),
});

const zComponent = z.object({
  id: zName,
  type: z.string().min(1).max(80),
  layout: zLayout,
  props: z.record(z.string().max(64), z.unknown()),
  events: z.array(z.object({ event: z.string().min(1).max(40), actions: zActions })).max(20).optional(),
  parent: zName.nullable().optional(),
  slot: z.string().max(64).nullable().optional(),
  hidden: z.string().max(EXPR_LIMITS.length).optional(),
  mobileHidden: z.boolean().optional(),
});

const zQuery = z.object({
  id: zName,
  provider: z.string().min(1).max(100),
  connectionId: zId.nullable().optional(),
  inputs: z.record(z.string().max(64), z.unknown()),
  trigger: z.enum(QUERY_TRIGGERS),
  intervalSeconds: z.number().int().min(APP_LIMITS.minIntervalSeconds).max(APP_LIMITS.maxIntervalSeconds).optional(),
  transform: z.string().max(APP_LIMITS.transformCode).optional(),
  confirm: z
    .object({
      required: z.boolean(),
      title: z.string().max(200).optional(),
      message: z.string().max(4000).optional(),
      typeToConfirm: z.string().max(500).optional(),
    })
    .optional(),
  requiresRole: zAppRole.optional(),
  approval: z
    .object({
      required: z.boolean(),
      approverIds: z.array(zId).max(50).optional(),
      minRole: zAppRole.optional(),
      channelIds: z.array(zId).max(20).optional(),
      expiresMinutes: z.number().int().min(1).max(APP_LIMITS.approvalMinutes).optional(),
      message: z.string().max(4000).optional(),
    })
    .optional(),
  timeoutMs: z.number().int().min(500).max(APP_LIMITS.maxTimeoutMs).optional(),
  onSuccess: zActions.optional(),
  onFailure: zActions.optional(),
  description: z.string().max(2000).optional(),
});

const zSettings = z.object({
  maxWidth: z.enum(['narrow', 'wide', 'full']).optional(),
  iframeOrigins: z.array(z.string().max(300)).max(50).optional(),
  params: z
    .array(z.object({ name: zName, label: z.string().max(100).optional(), required: z.boolean().optional() }))
    .max(20)
    .optional(),
  launch: z
    .object({
      alerts: z.boolean().optional(),
      incidents: z.boolean().optional(),
      serviceIds: z.array(zId).max(100).optional(),
      severities: z.array(z.string().max(20)).max(10).optional(),
    })
    .optional(),
});

export const zAppDefinition = z.object({
  version: z.literal(1),
  components: z.array(zComponent).max(APP_LIMITS.components),
  queries: z.array(zQuery).max(APP_LIMITS.queries),
  state: z
    .array(z.object({ name: zName, initial: z.unknown().optional(), description: z.string().max(500).optional() }))
    .max(APP_LIMITS.state),
  settings: zSettings.optional(),
});

const zRule = z.object({ role: zAppRole.nullable(), userIds: z.array(zId).max(500), teamIds: z.array(zId).max(200) });
export const zAppAccess = z.object({ use: zRule, edit: zRule });

/** Throws a 400 unless the value is plain JSON: bounded depth and strings, no prototype keys. */
export function assertPlainJson(value: unknown, path: string, depth = 0): void {
  if (depth > 24) throw badRequest(`${path} is nested too deeply`);
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw badRequest(`${path} must be a finite number`);
    return;
  }
  if (typeof value === 'string') {
    if (value.length > EXPR_LIMITS.template) throw badRequest(`${path} is too long`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 10_000) throw badRequest(`${path} has too many items`);
    value.forEach((v, i) => assertPlainJson(v, `${path}[${i}]`, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw badRequest(`${path} must be a plain object`);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (BLOCKED_KEYS.has(k)) throw badRequest(`${path} uses the reserved key "${k}"`);
      if (v !== undefined) assertPlainJson(v, `${path}.${k}`, depth + 1);
    }
    return;
  }
  throw badRequest(`${path} must be JSON`);
}

/** Validates and normalizes a definition (unknown keys are dropped). Lint runs separately. */
export function parseDefinition(raw: unknown): AppDefinition {
  const res = zAppDefinition.safeParse(raw ?? {});
  if (!res.success) throw badRequest(`Invalid app definition: ${formatZodError(res.error)}`);
  const def = res.data as AppDefinition;
  assertPlainJson(def, 'definition');
  const bytes = Buffer.byteLength(JSON.stringify(def));
  if (bytes > APP_LIMITS.definitionBytes) throw badRequest(`The app definition is too large (${Math.round(bytes / 1024)} KB; at most ${APP_LIMITS.definitionBytes / 1000} KB)`);
  return def;
}

export function parseAccess(raw: unknown): AppAccess {
  const res = zAppAccess.safeParse(raw ?? {});
  if (!res.success) throw badRequest(`Invalid access rules: ${formatZodError(res.error)}`);
  return res.data;
}
