// Approvals for app actions. A request keeps the redacted inputs approvers see and the exact rendered
// inputs (sealed with the instance secret) the action later runs with. Approving runs the action
// with the approver's authority, recording who asked; requesters never approve their own requests.
import { and, desc, eq, gt, lte, type SQL } from 'drizzle-orm';
import { hasRole, userCan, type AuthUser } from '../auth';
import { seal, unseal } from '../auth/seal';
import { appApprovals, appRuns, apps } from '../db/schema';
import type { Ctx } from '../engine/context';
import { conflict, forbidden, HttpError, notFound } from '../lib/util';
import { notifyChannels, noticeMessage } from '../notify/send';
import { recordAudit } from '../platform/audit';
import { APP_LIMITS, APPROVAL_STATUSES, redactValue, type AppApprovalInfo, type AppApprovalStatus, type AppQuery, type ProviderKind } from '../shared/appbuilder';
import { Budget, renderText, type Scope } from '../shared/appbuilder-expr';
import type { Role } from '../shared/types';
import type { AppContext } from './context';
import { executeQuery, failureOf, type ExecSpec } from './execute';
import { providerDenial, secretFields, validateInputs, type ProviderActor, type ServerProvider } from './provider-core';
import { getProvider } from './providers';
import { trackApp } from './state';
import { bumpUsage, memberOf, rightsOf, type AppRow } from './store';

type ApprovalRow = typeof appApprovals.$inferSelect;

const PURPOSE = 'app-approval';
const DEFAULT_EXPIRY_MINUTES = 24 * 60;
/** Results kept on a decided request (bigger ones are summarised). */
const RESULT_KEEP_BYTES = 64_000;

interface SealedRequest {
  inputs: Record<string, unknown>;
  spec: ExecSpec;
  kind: ProviderKind;
  context: { alertId: number | null; incidentId: string | null };
  contextValue: unknown;
}

export interface Origin {
  ip: string | null;
  userAgent: string | null;
}

/** What approvers and run records show about where an app was opened from. */
export function contextSummary(c: AppContext): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  const alert = c.value.alert;
  const incident = c.value.incident;
  if (alert) out.alert = { id: alert.id, summary: alert.summary, severity: alert.severity, status: alert.status };
  if (incident) out.incident = { id: incident.id, key: incident.key, title: incident.title, severity: incident.severity };
  if (c.value.service) out.service = c.value.service;
  if (Object.keys(c.value.params).length) out.params = c.value.params;
  return Object.keys(out).length ? out : null;
}

const isExpired = (r: Pick<ApprovalRow, 'status' | 'expiresAt'>) => r.status === 'pending' && r.expiresAt.getTime() <= Date.now();

/** The status people see: a pending request past its deadline reads as expired before the sweep marks it. */
export function approvalStatusOf(r: Pick<ApprovalRow, 'status' | 'expiresAt'>): AppApprovalStatus {
  if (isExpired(r)) return 'expired';
  return APPROVAL_STATUSES.includes(r.status as AppApprovalStatus) ? (r.status as AppApprovalStatus) : 'failed';
}

/**
 * Whether `user` may approve or reject: the request is pending, they are not the requester, they
 * may use apps, and they are a listed approver, hold the minimum role, or are an admin.
 */
export function canDecideApproval(r: Pick<ApprovalRow, 'status' | 'expiresAt' | 'requestedBy' | 'approverIds' | 'minRole'>, user: AuthUser): boolean {
  if (r.status !== 'pending' || isExpired(r)) return false;
  if (r.requestedBy === user.id || user.teamId || !userCan(user, 'apps.run')) return false;
  if (hasRole(user, 'admin')) return true;
  const ids = r.approverIds ?? [];
  if (ids.length) return ids.includes(user.id);
  return hasRole(user, ((r.minRole as Role | null) ?? 'responder') as Role);
}

function present(r: ApprovalRow, appName: string, user: AuthUser): AppApprovalInfo {
  const status = approvalStatusOf(r);
  return {
    id: r.id,
    appId: r.appId,
    appName,
    version: r.version,
    queryName: r.queryName,
    provider: r.provider,
    providerLabel: getProvider(r.provider)?.label ?? r.provider,
    requestedBy: { id: r.requestedBy, name: r.requestedByName },
    inputs: r.inputs ?? null,
    message: r.message,
    reason: r.reason,
    status,
    approverIds: r.approverIds ?? [],
    minRole: (r.minRole as Role | null) ?? null,
    decidedBy: r.decidedBy || r.decidedByName ? { id: r.decidedBy, name: r.decidedByName ?? '' } : null,
    comment: r.comment,
    decidedAt: r.decidedAt?.toISOString() ?? null,
    expiresAt: r.expiresAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
    result: r.result ?? null,
    error: r.error ?? null,
    canDecide: canDecideApproval(r, user),
    context: r.context ?? null,
  };
}

// ------------------------------------------------------------------ requesting

export interface ApprovalRequest {
  row: AppRow;
  version: number;
  query: AppQuery;
  provider: ServerProvider;
  kind: ProviderKind;
  requester: AuthUser;
  inputs: Record<string, unknown>;
  scope: Scope;
  context: AppContext;
  reason: string;
}

export async function createApproval(ctx: Ctx, x: ApprovalRequest): Promise<{ id: string; expiresAt: Date }> {
  const a = x.query.approval ?? { required: true };
  let message = '';
  if (a.message?.trim()) {
    try {
      message = renderText(a.message, x.scope, new Budget({ timeoutMs: 500 }));
    } catch {
      message = a.message;
    }
  }
  message = message.slice(0, 4000);
  const minutes = Math.min(APP_LIMITS.approvalMinutes, Math.max(5, Math.round(a.expiresMinutes ?? DEFAULT_EXPIRY_MINUTES)));
  const expiresAt = new Date(Date.now() + minutes * 60_000);
  const sealed: SealedRequest = {
    inputs: x.inputs,
    spec: { provider: x.query.provider, connectionId: x.query.connectionId ?? null, transform: x.query.transform, timeoutMs: x.query.timeoutMs },
    kind: x.kind,
    context: { alertId: x.context.alertId, incidentId: x.context.incidentId },
    contextValue: x.context.value,
  };
  const channelIds = [...new Set(a.channelIds ?? [])];
  const [row] = await ctx.db
    .insert(appApprovals)
    .values({
      appId: x.row.id,
      version: x.version,
      queryName: x.query.id,
      provider: x.query.provider,
      connectionId: x.query.connectionId ?? null,
      requestedBy: x.requester.id,
      requestedByName: x.requester.name,
      inputs: redactValue(x.inputs, secretFields(x.provider)),
      sealedInputs: seal(ctx.secret, PURPOSE, JSON.stringify(sealed)),
      approverIds: [...new Set(a.approverIds ?? [])],
      minRole: a.minRole ?? null,
      channelIds,
      message,
      reason: x.reason.slice(0, 2000),
      expiresAt,
      context: contextSummary(x.context),
    })
    .returning({ id: appApprovals.id });
  if (channelIds.length) {
    const lines = [`${x.requester.name} asked to run ${x.provider.label} (${x.query.id}) in ${x.row.name}.`];
    if (message) lines.push(message);
    if (x.reason) lines.push(`Reason: ${x.reason}`);
    const msg = noticeMessage(ctx, {
      title: `Approval needed: ${x.row.name}`,
      text: lines.join('\n\n'),
      url: `/app-builder/approvals?id=${row.id}`,
      state: 'degraded',
      severity: 'warning',
      data: { appId: x.row.id, appApprovalId: row.id },
    });
    void trackApp(
      ctx,
      notifyChannels(ctx, channelIds, msg).then((results) => {
        for (const r of results.filter((x) => !x.ok && !x.skipped)) ctx.log.child('appbuilder').warn(`could not notify ${r.name} about app approval ${row.id}`, r.error);
      }),
    );
  }
  return { id: row.id, expiresAt };
}

// ------------------------------------------------------------------ reading

async function loadRow(ctx: Ctx, id: string): Promise<{ r: ApprovalRow; app: AppRow }> {
  const [hit] = await ctx.db.select({ r: appApprovals, app: apps }).from(appApprovals).innerJoin(apps, eq(apps.id, appApprovals.appId)).where(eq(appApprovals.id, id));
  if (!hit) throw notFound('Approval');
  return hit;
}

export interface ApprovalFilter {
  status?: AppApprovalStatus;
  appId?: string;
  /** Only requests the member can decide. */
  decidable?: boolean;
  limit?: number;
}

/** Requests the member asked for, can decide, or belong to apps they use (admins see all). */
export async function listApprovals(ctx: Ctx, user: AuthUser, f: ApprovalFilter = {}): Promise<AppApprovalInfo[]> {
  const m = await memberOf(ctx, user);
  const now = new Date();
  const conds: SQL[] = [];
  if (f.status === 'pending') conds.push(eq(appApprovals.status, 'pending'), gt(appApprovals.expiresAt, now));
  else if (f.status === 'expired') conds.push(eq(appApprovals.status, 'expired'));
  else if (f.status) conds.push(eq(appApprovals.status, f.status));
  if (f.appId) conds.push(eq(appApprovals.appId, f.appId));
  const rows = await ctx.db
    .select({ r: appApprovals, appName: apps.name, access: apps.access, ownerId: apps.ownerId, ownerTeamId: apps.ownerTeamId })
    .from(appApprovals)
    .innerJoin(apps, eq(apps.id, appApprovals.appId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(appApprovals.createdAt))
    .limit(500);
  const admin = hasRole(user, 'admin');
  return rows
    .filter(({ r, access, ownerId, ownerTeamId }) => {
      if (f.decidable) return canDecideApproval(r, user);
      return admin || r.requestedBy === user.id || canDecideApproval(r, user) || rightsOf({ access, ownerId, ownerTeamId }, m).use;
    })
    .slice(0, Math.min(Math.max(f.limit ?? 100, 1), 500))
    .map(({ r, appName }) => present(r, appName, user));
}

export async function getApproval(ctx: Ctx, user: AuthUser, id: string): Promise<AppApprovalInfo> {
  const { r, app } = await loadRow(ctx, id);
  const m = await memberOf(ctx, user);
  if (!(hasRole(user, 'admin') || r.requestedBy === user.id || canDecideApproval(r, user) || rightsOf(app, m).use)) throw notFound('Approval');
  return present(r, app.name, user);
}

// ------------------------------------------------------------------ deciding

function openSealed(ctx: Ctx, stored: string): SealedRequest {
  const text = unseal(ctx.secret, PURPOSE, stored);
  if (!text) throw new HttpError(409, 'The request can no longer be read (the instance secret changed); ask for it again');
  return JSON.parse(text) as SealedRequest;
}

function keptResult(data: unknown): unknown {
  const text = JSON.stringify(data ?? null);
  if (Buffer.byteLength(text) > RESULT_KEEP_BYTES) return { note: 'The result was too large to keep with the request', bytes: Buffer.byteLength(text) };
  return redactValue(JSON.parse(text));
}

/** Approves (and runs) or rejects a pending request. */
export async function decideApproval(
  ctx: Ctx,
  user: AuthUser,
  id: string,
  decision: { approve: boolean; comment?: string },
  origin: Origin | null,
): Promise<AppApprovalInfo> {
  const { r, app } = await loadRow(ctx, id);
  if (r.status !== 'pending') throw conflict(`This request was already ${r.status}`);
  if (isExpired(r)) {
    await ctx.db
      .update(appApprovals)
      .set({ status: 'expired', decidedAt: new Date() })
      .where(and(eq(appApprovals.id, id), eq(appApprovals.status, 'pending')));
    throw conflict('This request expired');
  }
  if (r.requestedBy === user.id) throw forbidden('You cannot approve or reject your own request');
  if (!canDecideApproval(r, user)) throw forbidden('You are not an approver for this request');
  const comment = (decision.comment ?? '').trim().slice(0, 2000);
  const provider = getProvider(r.provider);
  let sealed: SealedRequest | null = null;
  if (decision.approve) {
    if (!provider) throw conflict(`The provider "${r.provider}" is no longer available; reject the request instead`);
    sealed = openSealed(ctx, r.sealedInputs);
    // The action runs with the approver's authority, so they must be allowed to run it themselves.
    const denial = providerDenial(user, provider, sealed.kind);
    if (denial) throw forbidden(`You cannot approve this request: ${denial}`);
  }
  const [decided] = await ctx.db
    .update(appApprovals)
    .set({ status: decision.approve ? 'approved' : 'rejected', decidedBy: user.id, decidedByName: user.name, comment, decidedAt: new Date() })
    .where(and(eq(appApprovals.id, id), eq(appApprovals.status, 'pending')))
    .returning();
  if (!decided) throw conflict('Someone else decided this request first');
  await recordAudit(ctx.db, {
    userId: user.id,
    action: decision.approve ? 'app.approval.approve' : 'app.approval.reject',
    entityType: 'app_approval',
    entityId: id,
    meta: { app: { id: app.id, name: app.name }, query: r.queryName, provider: r.provider, requestedBy: r.requestedByName, comment: comment || undefined },
    ip: origin?.ip ?? null,
    userAgent: origin?.userAgent ?? null,
    via: user.via,
  });
  if (!decision.approve || !sealed || !provider) return present(decided, app.name, user);

  const m = await memberOf(ctx, user);
  const actor: ProviderActor = { id: user.id, name: user.name, email: user.email, role: user.role, teamIds: m.teamIds, auth: user };
  const started = Date.now();
  let status: 'ok' | 'error' = 'ok';
  let error: string | null = null;
  let resultBytes = 0;
  let result: unknown = null;
  try {
    const inputs = validateInputs(provider, sealed.inputs);
    const out = await executeQuery({
      ctx,
      spec: sealed.spec,
      provider,
      kind: sealed.kind,
      actor,
      requester: { id: r.requestedBy, name: r.requestedByName },
      inputs,
      app: { id: app.id, name: app.name, version: r.version },
      queryId: r.queryName,
      context: sealed.context,
      contextValue: sealed.contextValue,
      approvalId: r.id,
      request: origin,
    });
    result = keptResult(out.data);
    resultBytes = out.resultBytes;
  } catch (err) {
    status = 'error';
    error = failureOf(ctx, err).message;
  }
  const durationMs = Date.now() - started;
  const [final] = await ctx.db
    .update(appApprovals)
    .set(status === 'ok' ? { result } : { status: 'failed', error })
    .where(eq(appApprovals.id, id))
    .returning();
  try {
    await ctx.db.insert(appRuns).values({
      appId: app.id,
      version: r.version,
      queryName: r.queryName,
      provider: r.provider,
      kind: sealed.kind,
      userId: user.id,
      userName: user.name,
      status,
      inputs: r.inputs,
      error,
      durationMs,
      resultBytes,
      context: r.context,
      approvalId: r.id,
    });
    await recordAudit(ctx.db, {
      userId: user.id,
      action: 'app.action.run',
      entityType: 'app',
      entityId: app.id,
      meta: { query: r.queryName, provider: r.provider, version: r.version, status, error: error ?? undefined, approvalId: r.id, requestedBy: r.requestedByName },
      ip: origin?.ip ?? null,
      userAgent: origin?.userAgent ?? null,
      via: 'app',
    });
  } catch (err) {
    ctx.log.child('appbuilder').warn('could not record an approved app action', err instanceof Error ? err.message : err);
  }
  await bumpUsage(ctx, app.id, user.id, { actionRuns: 1, actionErrors: status === 'ok' ? 0 : 1 });
  return present(final ?? decided, app.name, user);
}

/** The requester (or an admin) withdraws a pending request. */
export async function cancelApproval(ctx: Ctx, user: AuthUser, id: string, origin: Origin | null): Promise<AppApprovalInfo> {
  const { r, app } = await loadRow(ctx, id);
  if (r.requestedBy !== user.id && !hasRole(user, 'admin')) throw forbidden('Only the requester or an admin can cancel this request');
  if (r.status !== 'pending' || isExpired(r)) throw conflict(`This request was already ${isExpired(r) ? 'expired' : r.status}`);
  const [done] = await ctx.db
    .update(appApprovals)
    .set({ status: 'cancelled', decidedBy: user.id, decidedByName: user.name, decidedAt: new Date() })
    .where(and(eq(appApprovals.id, id), eq(appApprovals.status, 'pending')))
    .returning();
  if (!done) throw conflict('Someone decided this request first');
  await recordAudit(ctx.db, {
    userId: user.id,
    action: 'app.approval.cancel',
    entityType: 'app_approval',
    entityId: id,
    meta: { app: { id: app.id, name: app.name }, query: r.queryName },
    ip: origin?.ip ?? null,
    userAgent: origin?.userAgent ?? null,
    via: user.via,
  });
  return present(done, app.name, user);
}

/** Marks requests nobody decided in time as expired (the runtime loop calls this). */
export async function expireApprovals(ctx: Ctx): Promise<number> {
  const done = await ctx.db
    .update(appApprovals)
    .set({ status: 'expired', decidedAt: new Date() })
    .where(and(eq(appApprovals.status, 'pending'), lte(appApprovals.expiresAt, new Date())))
    .returning({ id: appApprovals.id });
  return done.length;
}
