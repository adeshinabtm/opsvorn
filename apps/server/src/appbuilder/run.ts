// Runs a query of an app for a member. The browser only sends the values its expressions read
// (component values, state, the event); the server takes the query from the stored definition,
// renders its inputs again with the server's own currentUser, app and context, checks access,
// confirmation and approval, then executes it. Actions and failed reads are recorded in app_runs,
// actions in the audit log, and everything is counted in the usage analytics.
import { and, desc, eq, lt, type SQL } from 'drizzle-orm';
import { hasRole, RateLimiter, userCan, type AuthUser } from '../auth';
import { appApprovals, appRuns, apps } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, forbidden, HttpError, notFound } from '../lib/util';
import { recordAudit } from '../platform/audit';
import { queryKind, redactValue, type AppDefinition, type AppRunContextInput, type AppRunRecord, type AppRunResponse, type ProviderKind } from '../shared/appbuilder';
import { Budget, ExprError, renderDeep, renderText, type Scope } from '../shared/appbuilder-expr';
import { approvalStatusOf, contextSummary, createApproval, type Origin } from './approvals';
import { loadAppContext, type AppContext } from './context';
import { executeQuery, failureOf } from './execute';
import { ProviderError, providerDenial, secretFields, validateInputs, type ProviderActor } from './provider-core';
import { getProvider, providerMap } from './providers';
import { assertPlainJson } from './schema';
import { bumpUsage, draftOf, loadApp, memberOf, rightsOf, versionDefinition, type AppRow, type Member } from './store';

export interface RunBody {
  /** Published version the page was loaded with; 0 runs the draft (editors). Omitted: the live version. */
  version?: number;
  /** Values the query's templates read (component values, state, other queries, `event`). */
  scope?: Record<string, unknown>;
  context?: AppRunContextInput;
  confirmed?: boolean;
  /** What the user typed in a type-to-confirm dialog. */
  confirmText?: string;
  /** Why the user asks, for actions that need approval. */
  reason?: string;
}

const SCOPE_MAX_BYTES = 1_000_000;
const RENDER_LIMITS = { timeoutMs: 1000, maxSteps: 2_000_000 };

/** Reads per member and minute, and actions per member, app and minute. */
export const RUN_RATE = { queries: 600, actions: 30 };
const queryLimiter = new RateLimiter(RUN_RATE.queries, 60_000);
const actionLimiter = new RateLimiter(RUN_RATE.actions, 60_000);

function throttle(l: RateLimiter, key: string, what: string): void {
  try {
    l.check(key);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 429) throw new HttpError(429, `Too many ${what} in a minute; wait a moment and try again`);
    throw err;
  }
}

// Published versions never change, so their parsed definitions are kept per server.
const versionCache = new WeakMap<Ctx, Map<string, AppDefinition>>();

async function publishedVersion(ctx: Ctx, appId: string, version: number): Promise<AppDefinition | null> {
  let cache = versionCache.get(ctx);
  if (!cache) versionCache.set(ctx, (cache = new Map()));
  const key = `${appId}:${version}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const def = await versionDefinition(ctx, appId, version);
  if (!def) return null;
  if (cache.size >= 200) cache.delete(cache.keys().next().value as string);
  cache.set(key, def);
  return def;
}

/** The definition a run uses: the live version, or the draft for editors. */
async function definitionFor(ctx: Ctx, row: AppRow, canEdit: boolean, asked: number | undefined): Promise<{ version: number; def: AppDefinition }> {
  if (asked === 0 || (asked === undefined && row.publishedVersion === null)) {
    if (!canEdit) throw row.publishedVersion === null ? new HttpError(409, 'This app has not been published yet') : forbidden('Only editors can run the draft');
    return { version: 0, def: draftOf(row) };
  }
  const version = asked ?? (row.publishedVersion as number);
  const def = version === row.publishedVersion ? await publishedVersion(ctx, row.id, version) : null;
  if (!def) throw new HttpError(409, 'The app was republished; reload it to get the new version');
  return { version, def };
}

function clientScope(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('scope must be an object');
  assertPlainJson(raw, 'scope');
  if (Buffer.byteLength(JSON.stringify(raw)) > SCOPE_MAX_BYTES) throw new HttpError(413, 'The app state sent with the query is larger than 1 MB');
  return raw as Record<string, unknown>;
}

export const currentUserOf = (user: AuthUser, m: Member) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  teamIds: m.teamIds,
  timezone: user.timezone,
});

interface RunRecord {
  status: 'ok' | 'error' | 'denied' | 'pending_approval';
  inputs: unknown;
  error?: string | null;
  durationMs: number;
  resultBytes?: number;
  approvalId?: string | null;
}

export async function runAppQuery(ctx: Ctx, user: AuthUser, appId: string, name: string, body: RunBody, origin: Origin): Promise<AppRunResponse> {
  throttle(queryLimiter, user.id, 'app queries');
  const row = await loadApp(ctx, appId);
  const m = await memberOf(ctx, user);
  const rights = rightsOf(row, m);
  if (!rights.use) throw forbidden('You do not have access to this app');
  const { version, def } = await definitionFor(ctx, row, rights.edit, body.version);
  const q = def.queries.find((x) => x.id === name);
  if (!q) throw notFound('Query');
  const provider = getProvider(q.provider);
  const kind: ProviderKind = queryKind(q, providerMap()) ?? provider?.kind ?? 'query';
  if (kind === 'action') throttle(actionLimiter, `${user.id}:${row.id}`, 'app actions');
  const started = Date.now();
  let appCtx: AppContext | null = null;

  const record = async (r: RunRecord) => {
    try {
      await ctx.db.insert(appRuns).values({
        appId: row.id,
        version,
        queryName: q.id,
        provider: q.provider,
        kind,
        userId: user.id,
        userName: user.name,
        status: r.status,
        inputs: r.inputs === null || r.inputs === undefined ? null : redactValue(r.inputs, secretFields(provider)),
        error: r.error ?? null,
        durationMs: r.durationMs,
        resultBytes: r.resultBytes ?? 0,
        context: appCtx ? contextSummary(appCtx) : null,
        approvalId: r.approvalId ?? null,
      });
      if (kind === 'action') {
        await recordAudit(ctx.db, {
          userId: user.id,
          action: 'app.action.run',
          entityType: 'app',
          entityId: row.id,
          meta: { query: q.id, provider: q.provider, version, status: r.status, error: r.error ?? undefined, approvalId: r.approvalId ?? undefined },
          ip: origin.ip,
          userAgent: origin.userAgent,
          via: 'app',
        });
      }
    } catch (err) {
      ctx.log.child('appbuilder').warn('could not record an app run', err instanceof Error ? err.message : err);
    }
  };
  const failed = async (message: string, inputs: unknown, output?: unknown): Promise<AppRunResponse> => {
    const durationMs = Date.now() - started;
    await record({ status: 'error', inputs, error: message, durationMs });
    await bumpUsage(ctx, row.id, user.id, kind === 'action' ? { actionRuns: 1, actionErrors: 1 } : { queryRuns: 1, queryErrors: 1 });
    return { status: 'error', error: message, durationMs, kind, ...(output !== undefined ? { data: output } : {}) };
  };

  // Team keys never act. requiresRole gates who may ask; the provider's own permission is checked
  // against whoever's authority runs it: the member, or the approver of an approval request.
  const needsApproval = kind === 'action' && q.approval?.required === true;
  const denial =
    kind === 'action' && user.teamId
      ? 'Team API keys cannot run app actions'
      : q.requiresRole && !hasRole(user, q.requiresRole)
        ? `"${q.id}" needs the ${q.requiresRole} role or higher`
        : provider && !needsApproval
          ? providerDenial(user, provider, kind)
          : null;
  if (denial) {
    if (kind === 'action') await record({ status: 'denied', inputs: null, error: denial, durationMs: 0 });
    throw forbidden(denial);
  }
  if (!provider) return failed(`The provider "${q.provider}" is not available on this server`, null);

  const scopeIn = clientScope(body.scope);
  appCtx = await loadAppContext(ctx, user, body.context);
  const appInfo = { id: row.id, name: row.name, version };
  const scope: Scope = { ...scopeIn, currentUser: currentUserOf(user, m), app: appInfo, context: appCtx.value };

  let inputs: Record<string, unknown>;
  try {
    const rendered = renderDeep(q.inputs ?? {}, scope, new Budget(RENDER_LIMITS));
    inputs = validateInputs(provider, rendered && typeof rendered === 'object' && !Array.isArray(rendered) ? (rendered as Record<string, unknown>) : {});
  } catch (err) {
    if (err instanceof ExprError) return failed(`Could not work out the inputs: ${err.message}`, null);
    if (err instanceof ProviderError) return failed(err.message, null);
    throw err;
  }

  if (q.confirm?.required) {
    if (body.confirmed !== true) throw new HttpError(428, 'Confirm this action first');
    let expected = '';
    if (q.confirm.typeToConfirm?.trim()) {
      try {
        expected = renderText(q.confirm.typeToConfirm, scope, new Budget(RENDER_LIMITS)).trim();
      } catch (err) {
        if (err instanceof ExprError) return failed(`Could not work out the confirmation text: ${err.message}`, inputs);
        throw err;
      }
    }
    if (expected && (typeof body.confirmText === 'string' ? body.confirmText.trim() : '') !== expected) throw new HttpError(428, `Type "${expected}" to confirm`);
  }

  if (needsApproval) {
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const approval = await createApproval(ctx, { row, version, query: q, provider, kind, requester: user, inputs, scope, context: appCtx, reason });
    const durationMs = Date.now() - started;
    await record({ status: 'pending_approval', inputs, durationMs, approvalId: approval.id });
    return { status: 'pending_approval', approvalId: approval.id, durationMs, kind };
  }

  const actor: ProviderActor = { id: user.id, name: user.name, email: user.email, role: user.role, teamIds: m.teamIds, auth: user };
  try {
    const out = await executeQuery({
      ctx,
      spec: q,
      provider,
      kind,
      actor,
      requester: null,
      inputs,
      app: appInfo,
      queryId: q.id,
      context: { alertId: appCtx.alertId, incidentId: appCtx.incidentId },
      contextValue: appCtx.value,
      approvalId: null,
      request: origin,
    });
    const durationMs = Date.now() - started;
    if (kind === 'action') await record({ status: 'ok', inputs, durationMs, resultBytes: out.resultBytes });
    await bumpUsage(ctx, row.id, user.id, kind === 'action' ? { actionRuns: 1 } : { queryRuns: 1 });
    return {
      status: 'ok',
      data: out.data,
      durationMs,
      kind,
      ...(out.truncated ? { truncated: true } : {}),
      ...(out.logs.length ? { logs: out.logs } : {}),
    };
  } catch (err) {
    const f = failureOf(ctx, err);
    return failed(f.message, inputs, f.output);
  }
}

// ------------------------------------------------------------------ run history

export interface RunFilter {
  appId?: string;
  status?: string;
  kind?: ProviderKind;
  /** Run id to page before. */
  before?: number;
  limit?: number;
}

/**
 * Recorded runs: editors see every run of their apps, members their own runs, and auditors
 * (audit.read) everything.
 */
export async function listRuns(ctx: Ctx, user: AuthUser, f: RunFilter = {}): Promise<AppRunRecord[]> {
  const m = await memberOf(ctx, user);
  const conds: SQL[] = [];
  if (f.appId) conds.push(eq(appRuns.appId, f.appId));
  if (f.status) conds.push(eq(appRuns.status, f.status));
  if (f.kind) conds.push(eq(appRuns.kind, f.kind));
  if (f.before) conds.push(lt(appRuns.id, f.before));
  const all = userCan(user, 'audit.read');
  const rows = await ctx.db
    .select({
      run: appRuns,
      appName: apps.name,
      access: apps.access,
      ownerId: apps.ownerId,
      ownerTeamId: apps.ownerTeamId,
      approval: { status: appApprovals.status, expiresAt: appApprovals.expiresAt },
    })
    .from(appRuns)
    .innerJoin(apps, eq(apps.id, appRuns.appId))
    .leftJoin(appApprovals, and(eq(appRuns.status, 'pending_approval'), eq(appApprovals.id, appRuns.approvalId)))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(appRuns.id))
    .limit(1000);
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
  return rows
    .filter(({ run, access, ownerId, ownerTeamId }) => all || run.userId === user.id || rightsOf({ access, ownerId, ownerTeamId }, m).edit)
    .slice(0, limit)
    .map(({ run, appName, approval }) => ({
      id: run.id,
      appId: run.appId,
      appName,
      version: run.version,
      queryName: run.queryName,
      provider: run.provider,
      providerLabel: getProvider(run.provider)?.label ?? run.provider,
      kind: (run.kind === 'action' ? 'action' : 'query') as ProviderKind,
      userId: run.userId,
      userName: run.userName,
      status: run.status,
      inputs: run.inputs ?? null,
      error: run.error ?? null,
      durationMs: run.durationMs,
      approvalId: run.approvalId ?? null,
      approvalStatus: approval ? approvalStatusOf(approval) : null,
      createdAt: run.createdAt.toISOString(),
    }));
}

/** Ids of apps whose usage the member may see in analytics (null: every app). */
export async function analyticsScope(ctx: Ctx, user: AuthUser, appId?: string): Promise<string[] | null> {
  const m = await memberOf(ctx, user);
  if (appId) {
    const row = await loadApp(ctx, appId);
    if (!rightsOf(row, m).edit && !userCan(user, 'audit.read')) throw forbidden('Only editors of this app can see its analytics');
    return [row.id];
  }
  if (userCan(user, 'audit.read')) return null;
  const rows = await ctx.db.select({ id: apps.id, access: apps.access, ownerId: apps.ownerId, ownerTeamId: apps.ownerTeamId }).from(apps);
  return rows.filter((r) => rightsOf(r, m).edit).map((r) => r.id);
}
