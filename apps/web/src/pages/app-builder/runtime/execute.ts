// One query run from the browser: confirmation and approval dialogs, the request, and the
// callbacks. The server re-checks everything (permissions, confirmation, approval).
import { renderText, templateRefs, type Scope } from '@shared/appbuilder-expr';
import type { AppQuery, AppRunResponse } from '@shared/appbuilder';
import { ApiError, errorMessage } from '../../../lib/api';
import { toast } from '../../../lib/toast';
import { appsApi } from '../api';
import { runActions } from './actions';
import type { AskAnswer, AskOptions } from './RunDialog';
import { pruneScope, TRUSTED_ROOTS } from './scope';
import type { AppRuntime, RunOptions } from './store';

const safeText = (src: string | undefined, scope: Scope): string => {
  if (!src?.trim()) return '';
  try {
    return renderText(src, scope).trim();
  } catch {
    return '';
  }
};

function approversText(q: AppQuery): string {
  const a = q.approval;
  const parts: string[] = [];
  if (a?.approverIds?.length) parts.push(a.approverIds.length === 1 ? 'a named approver' : `one of ${a.approverIds.length} named approvers`);
  if (a?.minRole) parts.push(`anyone with the ${a.minRole} role or higher`);
  return parts.length ? parts.join(' or ') : 'an admin';
}

/** What to ask before an action runs, or null when it can run straight away. */
function askFor(rt: AppRuntime, q: AppQuery, scope: Scope, needsApproval: boolean): AskOptions | null {
  const confirm = q.confirm?.required === true;
  if (!confirm && !needsApproval) return null;
  const typeToConfirm = confirm ? safeText(q.confirm?.typeToConfirm, scope) : '';
  const message = (needsApproval && safeText(q.approval?.message, scope)) || (confirm ? safeText(q.confirm?.message, scope) : '');
  return {
    title: (confirm && q.confirm?.title?.trim()) || (needsApproval ? `Request approval to run ${q.id}` : `Run ${q.id}?`),
    message: message || undefined,
    typeToConfirm: typeToConfirm || undefined,
    approval: needsApproval ? { approvers: approversText(q) } : null,
    danger: rt.kindOf(q) === 'action',
  };
}

export async function executeQuery(rt: AppRuntime, q: AppQuery, opts: RunOptions): Promise<boolean | null> {
  const kind = rt.kindOf(q) ?? 'query';
  const locals = opts.locals ?? {};
  const scope = { ...rt.scope(), ...locals };
  const needsApproval = kind === 'action' && q.approval?.required === true;
  let answer: AskAnswer | null = {};
  const ask = askFor(rt, q, scope, needsApproval);
  if (ask) {
    answer = await rt.ask(ask);
    if (!answer) return null;
  }

  const n = (rt.seq[q.id] ?? 0) + 1;
  rt.seq[q.id] = n;
  rt.patchQuery(q.id, { loading: true });
  const refs = templateRefs([q.inputs, q.confirm?.message, q.confirm?.typeToConfirm, q.approval?.message]);
  const body = {
    version: rt.env.version,
    scope: pruneScope(scope, refs, TRUSTED_ROOTS),
    context: rt.env.runContext,
    ...(q.confirm?.required ? { confirmed: true, confirmText: answer.typed } : {}),
    ...(answer.reason ? { reason: answer.reason } : {}),
  };

  let res: AppRunResponse;
  try {
    try {
      // The server runs the stored draft, so the editor saves pending edits first.
      if (rt.env.beforeRun && !(await rt.env.beforeRun())) throw new Error('The draft could not be saved, so it did not run');
      res = await appsApi.run(rt.env.appId, q.id, body);
    } catch (err) {
      // The server worked out a different confirmation text (e.g. the data changed): ask again once.
      if (!(err instanceof ApiError) || err.status !== 428) throw err;
      const expected = /Type "(.*)" to confirm/.exec(err.message)?.[1];
      const again = await rt.ask({ ...(ask ?? { title: `Run ${q.id}?` }), typeToConfirm: expected || undefined, notice: err.message });
      if (!again) {
        if (rt.seq[q.id] === n) rt.patchQuery(q.id, { loading: false });
        return null;
      }
      res = await appsApi.run(rt.env.appId, q.id, { ...body, confirmed: true, confirmText: again.typed, ...(again.reason ? { reason: again.reason } : {}) });
    }
  } catch (err) {
    const message = errorMessage(err);
    if (rt.disposed) return null;
    if (rt.seq[q.id] === n) rt.patchQuery(q.id, { loading: false, error: message, status: 'error', ranAt: Date.now() });
    if (err instanceof ApiError && err.status === 409) toast.error('This app changed', { description: `${message}.` });
    else if (kind === 'action' || opts.manual) toast.error(`${q.id} failed`, { description: message });
    await runActions(rt, q.onFailure, {}, (opts.depth ?? 0) + 1);
    return false;
  }
  if (rt.disposed) return null;
  // A newer run of the same read already started; its result wins.
  if (rt.seq[q.id] !== n && kind === 'query') return null;

  const common = { loading: false, ranAt: Date.now(), durationMs: res.durationMs ?? null, logs: res.logs, truncated: res.truncated };
  if (res.status === 'pending_approval') {
    rt.patchQuery(q.id, { ...common, status: 'pending_approval', approvalId: res.approvalId, error: null });
    toast.info('Sent for approval', { description: 'It runs once someone approves it.', href: '/app-builder/approvals' });
    return null;
  }
  if (res.status === 'error') {
    rt.patchQuery(q.id, { ...common, status: 'error', error: res.error ?? 'The query failed', ...(res.data !== undefined ? { data: res.data } : {}) });
    if (kind === 'action' || opts.manual) toast.error(`${q.id} failed`, { description: res.error ?? undefined });
    await runActions(rt, q.onFailure, {}, (opts.depth ?? 0) + 1);
    return false;
  }
  rt.patchQuery(q.id, { ...common, status: 'ok', error: null, data: res.data ?? null });
  await runActions(rt, q.onSuccess, {}, (opts.depth ?? 0) + 1);
  return true;
}
