// Demo data of Workflow Automation (pnpm demo): connections to a small fake "Acme platform" API,
// eleven automations and runbooks, and a few weeks of run history. The history is simulated with the
// engine's rules (step paths, retries, approvals, for-each and parallel steps, outputs and logs), so
// run pages, approvals and the trigger log look exactly like real ones. One runbook run waits for an
// approval on the live Stripe incident: approving it in the UI resumes it in the real engine.

import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, desc, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { rows } from '../src/api/helpers';
import {
  alertLogs,
  alerts,
  changeEvents,
  channels,
  incidentTimeline,
  incidents,
  monitorEvents,
  monitors,
  scheduleOverrides,
  schedules,
  serviceDefinitions,
  services,
  users,
  workflowApprovals,
  workflowConnections,
  workflowEvents,
  workflowRuns,
  workflowSteps,
  workflowVersions,
  workflows,
} from '../src/db/schema';
import { addTimeline } from '../src/engine/incident-core';
import { onCallAt } from '../src/engine/oncall';
import { guessLinkKind } from '../src/shared/incidents';
import type { ScheduleLayer } from '../src/shared/types';
import { evalExpression, renderDeep, renderTemplate, renderText, stringify, truthy, type Scope } from '../src/shared/workflow-expr';
import {
  ACTION_MAP,
  coerceInputs,
  defaultInputs,
  stepTitle,
  WORKFLOW_LIMITS,
  type ActionStep,
  type ApprovalStep,
  type ForEachStep,
  type IfStep,
  type InputField,
  type ParallelStep,
  type ScriptStep,
  type StepLog,
  type StopStep,
  type SwitchStep,
  type WaitStep,
  type WorkflowDefinition,
  type WorkflowStep,
} from '../src/shared/workflows';
import { recordChangeEvents, type ChangeEventInput } from '../src/telemetry/intake/changes';
import { runUrl, toJson } from '../src/workflows/engine';
import { runScript } from '../src/workflows/script';
import { alertPayload, conditionHolds, incidentPayload, signBody, triggerRejects } from '../src/workflows/triggers';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';
import { CHECKOUT_GATE, demoReleases } from './demo-releases';

type Json = Record<string, unknown>;
type Level = StepLog['level'];

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ------------------------------------------------------------------ deterministic randomness

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let rand = mulberry32(20261214);
const between = (lo: number, hi: number) => lo + rand() * (hi - lo);
const int = (lo: number, hi: number) => Math.floor(between(lo, hi + 1));
const pickOne = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
const hex = (n: number) => Array.from({ length: n }, () => int(0, 15).toString(16)).join('');
const iso = (t: number) => new Date(t).toISOString();
const clip = (s: string, n = 2000) => (s.length > n ? s.slice(0, n) : s);
const str = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : stringify(v));
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined || v === '' ? [] : [v]);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** Time a worker needs to pick up a run or step again after a wait, a decision or a retry. */
const pickup = () => int(20, 400);

// ------------------------------------------------------------------ the fake Acme platform API

/** Deployments the fake cluster knows; restarting anything else answers 404 like Kubernetes does. */
const DEPLOYMENTS = ['web-frontend', 'checkout', 'order-worker', 'payments', 'search', 'recommendations', 'cart'];

/** Flag service, payments admin, Kubernetes, GitHub and Slack stand-ins, so live runs succeed. */
async function startPlatformApi(): Promise<{ url: string; server: http.Server }> {
  const flags = new Map<string, boolean>();
  let issue = 431;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, data: unknown, type = 'application/json; charset=utf-8') => {
        const text = typeof data === 'string' ? data : JSON.stringify(data);
        res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
        res.end(text);
      };
      const url = new URL(req.url ?? '/', 'http://acme.internal');
      const path = url.pathname;
      const method = req.method ?? 'GET';
      let body: Json = {};
      try {
        const parsed: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (parsed && typeof parsed === 'object') body = parsed as Json;
      } catch {
        body = {};
      }
      const authorized = /^Bearer \S+/.test(req.headers.authorization ?? '');
      let m: RegExpExecArray | null;
      if ((m = /^\/flag-service\/flags\/([^/]+)$/.exec(path))) {
        const key = decodeURIComponent(m[1]!);
        if (method === 'PATCH' || method === 'PUT') flags.set(key, body.enabled === true);
        return send(200, { key, enabled: flags.get(key) ?? true, updatedAt: new Date().toISOString() });
      }
      if (path.startsWith('/payments-admin/')) {
        if (!authorized) return send(401, { error: 'missing bearer token' });
        if (path === '/payments-admin/routing' && method === 'POST')
          return send(200, { processor: str(body.processor) || 'adyen', percent: Number(body.percent ?? 100), previous: 'stripe', changeId: `chg_${crypto.randomBytes(6).toString('hex')}` });
        if (path === '/payments-admin/routing') return send(200, { processor: 'stripe', percent: 100 });
        return send(404, { error: 'not found' });
      }
      if (path.startsWith('/k8s/')) {
        if (!authorized) return send(401, { kind: 'Status', status: 'Failure', message: 'Unauthorized', code: 401 });
        if (path === '/k8s/version') return send(200, { major: '1', minor: '30', gitVersion: 'v1.30.4' });
        if ((m = /^\/k8s\/apis\/apps\/v1\/namespaces\/([^/]+)\/deployments$/.exec(path)))
          return send(200, { kind: 'DeploymentList', items: DEPLOYMENTS.map((name) => ({ metadata: { name, namespace: m![1] }, spec: { replicas: 3 } })) });
        if ((m = /^\/k8s\/apis\/apps\/v1\/namespaces\/([^/]+)\/deployments\/([^/]+)$/.exec(path))) {
          const [, namespace, name] = m;
          if (!DEPLOYMENTS.includes(name!))
            return send(404, { kind: 'Status', status: 'Failure', message: `deployments.apps "${name}" not found`, reason: 'NotFound', code: 404 });
          return send(200, { kind: 'Deployment', metadata: { name, namespace }, spec: { replicas: 3 }, status: { replicas: 3, readyReplicas: 3 } });
        }
        return send(404, { kind: 'Status', status: 'Failure', message: 'the server could not find the requested resource', code: 404 });
      }
      if (path.startsWith('/github/')) {
        if (!authorized) return send(401, { message: 'Bad credentials' });
        if (path === '/github/user') return send(200, { login: 'acme-opsvorn-bot', id: 90210 });
        if ((m = /^\/github\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(path)) && method === 'POST') {
          issue += 1;
          return send(201, { number: issue, html_url: `https://github.com/${m[1]}/${m[2]}/issues/${issue}`, title: str(body.title) });
        }
        if (/^\/github\/repos\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/dispatches$/.test(path) && method === 'POST') return send(204, '');
        return send(404, { message: 'Not Found' });
      }
      if (path.startsWith('/slack/')) return send(200, 'ok', 'text/plain; charset=utf-8');
      send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

// ------------------------------------------------------------------ the world runs see

interface Person {
  id: string;
  name: string;
  email: string;
}

interface ChangeItem {
  ts: number;
  kind: string;
  title: string;
  service: string | null;
  env: string | null;
  version: string | null;
  author: string | null;
  url: string | null;
  source: string;
  tags: Record<string, string>;
}

interface AlertInfo {
  id: number;
  summary: string;
  severity: string;
  serviceName: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

interface OverrideInfo {
  type: string;
  userId: string | null;
  replacesUserId: string | null;
  startAt: Date;
  endAt: Date;
}

interface ConnectionInfo {
  name: string;
  kind: string;
  baseUrl: string;
  namespace: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface World {
  kit: DemoKit;
  now: number;
  /** When the live Stripe outage began. */
  outageAt: number;
  acmeUrl: string;
  people: Record<'ada' | 'grace' | 'alan' | 'katherine', Person>;
  userNames: Map<string, string>;
  channelNames: Map<string, string>;
  connections: Map<string, ConnectionInfo>;
  /** Change events (deploys, flags, config) visible to `opsvorn.changes.recent`, growing as runs record more. */
  changes: ChangeItem[];
  alerts: AlertInfo[];
  incidents: Array<{ createdAt: number; resolvedAt: number | null }>;
  schedules: Array<{ id: string; name: string; timezone: string; layers: ScheduleLayer[]; overrides: OverrideInfo[] }>;
  /** Down periods per monitor, from its status history. */
  monitorDown: Map<string, Array<{ from: number; to: number; message: string; service: string }>>;
  /** Periods when the shop's search answered with gateway timeouts. */
  searchSlow: Array<{ from: number; to: number }>;
  issueNumber: number;
}

// ------------------------------------------------------------------ the simulated engine

interface SimRow {
  path: string;
  stepId: string;
  kind: string;
  action: string | null;
  name: string;
  status: string;
  attempt: number;
  input: unknown;
  output: unknown;
  state: unknown;
  error: string | null;
  handled: boolean;
  logs: StepLog[];
  wakeAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
}

interface SimApproval {
  path: string;
  stepId: string;
  title: string;
  message: string;
  approverIds: string[];
  channelIds: string[];
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  onTimeout: 'approve' | 'reject';
  decidedBy: string | null;
  decidedByName: string | null;
  comment: string | null;
  decidedAt: number | null;
  expiresAt: number;
  createdAt: number;
}

/** What one attempt of a simulated action returns. */
interface ActResult {
  output?: unknown;
  /** The attempt fails with this message. */
  error?: string;
  retryable?: boolean;
  logs?: Array<[Level, string]>;
  /** How long the call took. */
  ms?: number;
}

interface Decision {
  status: 'approved' | 'rejected' | 'expired' | 'pending';
  by?: Person;
  comment?: string;
  /** From the request to the decision. */
  afterMs?: number;
}

/** Per-run overrides of what actions return and how approvals are decided. */
interface Scenario {
  act?: (stepId: string, inputs: Json, attempt: number, at: number) => ActResult | undefined;
  decide?: (stepId: string, at: number) => Decision | undefined;
}

interface RunCtx {
  world: World;
  id: string;
  workflowId: string;
  workflowName: string;
  scenario: Scenario;
  rows: SimRow[];
  approvals: SimApproval[];
}

interface Clock {
  t: number;
}

type Outcome =
  | { kind: 'done' }
  | { kind: 'failed'; error: string; status: 'failed' | 'cancelled' }
  | { kind: 'stopped'; status: 'succeeded' | 'failed' | 'cancelled'; message: string }
  | { kind: 'blocked'; wakeAt: number };

const DONE: Outcome = { kind: 'done' };
const failed = (error: string, status: 'failed' | 'cancelled' = 'failed'): Outcome => ({ kind: 'failed', error, status });
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

function evaluate(src: string, scope: Scope): unknown {
  return src.includes('{{') ? renderTemplate(src, scope) : evalExpression(src, scope);
}

function addLog(logs: StepLog[], at: number, message: string, level: Level = 'info'): void {
  logs.push({ at: iso(at), level, message });
}

function openRow(rc: RunCtx, step: WorkflowStep, path: string, at: number): SimRow {
  const row: SimRow = {
    path,
    stepId: step.id,
    kind: step.kind,
    action: step.kind === 'action' ? step.action : null,
    name: stepTitle(step).slice(0, 200),
    status: 'running',
    attempt: 1,
    input: null,
    output: null,
    state: null,
    error: null,
    handled: false,
    logs: [],
    wakeAt: null,
    startedAt: at,
    finishedAt: null,
    durationMs: null,
  };
  rc.rows.push(row);
  return row;
}

function closeRow(row: SimRow, status: string, at: number, patch: Partial<SimRow> = {}): void {
  Object.assign(row, patch, { status, finishedAt: at, durationMs: Math.max(0, at - (row.startedAt ?? at)), wakeAt: null });
}

function setScope(scope: Scope, id: string, row: SimRow): void {
  (scope.steps as Json)[id] = { output: row.output, status: row.status, error: row.error, attempt: row.attempt };
}

async function walkList(rc: RunCtx, steps: WorkflowStep[] | undefined, prefix: string, scope: Scope, clock: Clock): Promise<Outcome> {
  for (const step of steps ?? []) {
    const o = await walkStep(rc, step, prefix ? `${prefix}/${step.id}` : step.id, scope, clock);
    if (o.kind !== 'done') return o;
  }
  return DONE;
}

async function walkStep(rc: RunCtx, step: WorkflowStep, path: string, scope: Scope, clock: Clock): Promise<Outcome> {
  clock.t += int(3, 15);
  scope.now = iso(clock.t);
  if (step.disabled) {
    closeRow(openRow(rc, step, path, clock.t), 'skipped', clock.t);
    return DONE;
  }
  switch (step.kind) {
    case 'action':
    case 'script':
      return runLeaf(rc, step, path, scope, clock);
    case 'wait':
      return runWait(rc, step, path, scope, clock);
    case 'approval':
      return runApproval(rc, step, path, scope, clock);
    case 'stop':
      return runStop(rc, step, path, scope, clock);
    default:
      return runComposite(rc, step, path, scope, clock);
  }
}

async function runLeaf(rc: RunCtx, step: ActionStep | ScriptStep, path: string, scope: Scope, clock: Clock): Promise<Outcome> {
  const row = openRow(rc, step, path, clock.t);
  const maxAttempts = 1 + Math.min(10, Math.max(0, Math.trunc(step.retry?.attempts ?? 0)));
  let inputs: Json = {};
  if (step.kind === 'action') {
    const def = ACTION_MAP[step.action];
    inputs = renderDeep({ ...(def ? defaultInputs(def) : {}), ...(step.inputs ?? {}) }, scope) as Json;
    row.input = toJson(inputs, 64 * 1024);
    const conn = step.connectionId ? rc.world.connections.get(step.connectionId) : undefined;
    if (conn) conn.lastUsedAt = Math.max(conn.lastUsedAt ?? 0, clock.t);
  }
  for (let attempt = 1; ; attempt++) {
    row.attempt = attempt;
    let res: ActResult;
    try {
      if (step.kind === 'script') res = simScript(step, scope);
      else res = rc.scenario.act?.(step.id, inputs, attempt, clock.t) ?? (await fakeAction(rc, step, path, inputs, clock.t));
    } catch (err) {
      res = { error: errorMessage(err), retryable: false };
    }
    clock.t += Math.max(1, Math.round(res.ms ?? between(4, 40)));
    for (const [level, message] of res.logs ?? []) addLog(row.logs, clock.t, message, level);
    if (res.error === undefined) {
      closeRow(row, 'succeeded', clock.t, { output: toJson(res.output ?? null), error: null });
      setScope(scope, step.id, row);
      return DONE;
    }
    addLog(row.logs, clock.t, `Attempt ${attempt} failed: ${res.error}`, 'error');
    if (res.retryable !== false && attempt < maxAttempts) {
      const factor = Math.min(10, Math.max(1, step.retry?.factor ?? 2));
      const d = Math.min(3600, Math.max(0, step.retry?.backoffSec ?? 0) * factor ** (attempt - 1));
      addLog(row.logs, clock.t, `Retrying in ${d < 10 ? d.toFixed(1).replace(/\.0$/, '') : Math.round(d)}s (attempt ${attempt + 1} of ${maxAttempts})`, 'warn');
      clock.t += Math.round(d * SEC) + pickup();
      continue;
    }
    closeRow(row, 'failed', clock.t, { output: toJson(res.output ?? null), error: clip(res.error) });
    if (step.onError === 'continue') {
      row.handled = true;
      setScope(scope, step.id, row);
      return DONE;
    }
    setScope(scope, step.id, row);
    if (step.onError === 'branch') {
      row.handled = true;
      scope.error = { message: res.error, stepId: step.id, status: 'failed' };
      return walkList(rc, step.errorSteps, `${path}!`, scope, clock);
    }
    return failed(`${stepTitle(step)}: ${res.error}`);
  }
}

function simScript(step: ScriptStep, scope: Scope): ActResult {
  const data = {
    trigger: scope.trigger,
    inputs: scope.inputs,
    steps: scope.steps,
    run: scope.run,
    workflow: scope.workflow,
    item: scope.item ?? null,
    index: scope.index ?? null,
    error: scope.error ?? null,
    now: scope.now,
  };
  const out = runScript(step.code, data, 2000);
  return { output: out.output, logs: out.logs.map((l): [Level, string] => [l.level, l.message]), ms: int(3, 12) };
}

function runWait(rc: RunCtx, step: WaitStep, path: string, scope: Scope, clock: Clock): Outcome {
  const row = openRow(rc, step, path, clock.t);
  let wake: number;
  if (step.until?.trim()) {
    const at = Date.parse(str(renderTemplate(step.until, scope)));
    wake = Math.min(Number.isFinite(at) ? at : clock.t, clock.t + WORKFLOW_LIMITS.maxWaitSec * SEC);
  } else {
    const raw = typeof step.seconds === 'string' ? renderTemplate(step.seconds, scope) : step.seconds;
    wake = clock.t + Math.min(WORKFLOW_LIMITS.maxWaitSec, Math.max(0, Number(raw) || 0)) * SEC;
  }
  if (wake <= clock.t) {
    closeRow(row, 'succeeded', clock.t, { output: { waitedSec: 0, until: iso(wake) } });
    setScope(scope, step.id, row);
    return DONE;
  }
  row.input = { until: iso(wake) };
  if (wake > rc.world.now) {
    row.status = 'waiting';
    row.wakeAt = wake;
    return { kind: 'blocked', wakeAt: wake };
  }
  const start = clock.t;
  clock.t = wake + pickup();
  closeRow(row, 'succeeded', clock.t, { output: { waitedSec: Math.round((clock.t - start) / SEC), until: iso(wake) } });
  setScope(scope, step.id, row);
  return DONE;
}

const APPROVE_COMMENTS = ['', '', 'Go ahead.', 'Approved.', 'LGTM, watching the dashboards.', 'OK from me.'];

function defaultDecision(rc: RunCtx, approverIds: string[], at: number): Decision {
  const people = Object.values(rc.world.people);
  const allowed = approverIds.length ? people.filter((p) => approverIds.includes(p.id)) : people.filter((p) => p.id !== rc.world.people.ada.id);
  const by = pickOne(allowed.length ? allowed : people);
  // During the live Stripe outage, restarts and similar fixes would not help: responders say so.
  if (at >= rc.world.outageAt) return { status: 'rejected', by, comment: 'Not now: these errors come from Stripe timing out, a restart will not help.', afterMs: between(50 * SEC, 3 * MIN) };
  return { status: 'approved', by, comment: pickOne(APPROVE_COMMENTS), afterMs: between(35 * SEC, 4 * MIN) };
}

function runApproval(rc: RunCtx, step: ApprovalStep, path: string, scope: Scope, clock: Clock): Outcome {
  const row = openRow(rc, step, path, clock.t);
  const title = clip(renderText(step.title?.trim() || stepTitle(step), scope), 200);
  const message = clip(renderText(step.message ?? '', scope), 4000);
  const timeoutSec = Math.min(WORKFLOW_LIMITS.maxApprovalSec, Math.max(1, Number(step.timeoutSec ?? 3600)));
  const createdAt = clock.t;
  const expiresAt = createdAt + timeoutSec * SEC;
  const approverIds = (step.approverIds ?? []).filter((x) => typeof x === 'string');
  const channelIds = (step.channelIds ?? []).filter((x) => typeof x === 'string');
  row.input = { title, message, approverIds, channelIds };
  addLog(row.logs, createdAt, `Waiting for ${approverIds.length ? plural(approverIds.length, 'approver') : 'any responder'} until ${iso(expiresAt)}`);
  const approval: SimApproval = {
    path,
    stepId: step.id,
    title,
    message,
    approverIds,
    channelIds,
    status: 'pending',
    onTimeout: step.onTimeout === 'approve' ? 'approve' : 'reject',
    decidedBy: null,
    decidedByName: null,
    comment: null,
    decidedAt: null,
    expiresAt,
    createdAt,
  };
  rc.approvals.push(approval);
  const d = rc.scenario.decide?.(step.id, createdAt) ?? defaultDecision(rc, approverIds, createdAt);
  const decidedAt = d.status === 'expired' ? expiresAt + pickup() : createdAt + Math.min(timeoutSec * SEC - SEC, Math.max(5 * SEC, Math.round(d.afterMs ?? 90 * SEC)));
  if (d.status === 'pending' || decidedAt > rc.world.now) {
    row.status = 'waiting';
    row.wakeAt = expiresAt;
    return { kind: 'blocked', wakeAt: expiresAt };
  }
  approval.status = d.status;
  approval.decidedAt = decidedAt;
  if (d.status !== 'expired') {
    const by = d.by ?? rc.world.people.grace;
    approval.decidedBy = by.id;
    approval.decidedByName = by.name;
    approval.comment = (d.comment ?? '').slice(0, 2000);
  }
  clock.t = decidedAt + pickup();
  const approved = d.status === 'approved' || (d.status === 'expired' && approval.onTimeout === 'approve');
  const output = { approved, decision: d.status, decidedBy: approval.decidedByName ?? null, comment: approval.comment ?? '', timedOut: d.status === 'expired' };
  if (approved) {
    closeRow(row, 'succeeded', clock.t, { output });
    setScope(scope, step.id, row);
    return DONE;
  }
  const error = d.status === 'expired' ? 'The approval timed out' : `Rejected by ${approval.decidedByName ?? 'an approver'}${approval.comment ? `: ${approval.comment}` : ''}`;
  closeRow(row, 'rejected', clock.t, { output, error: clip(error) });
  setScope(scope, step.id, row);
  return failed(`${stepTitle(step)}: ${error}`, 'cancelled');
}

function runStop(rc: RunCtx, step: StopStep, path: string, scope: Scope, clock: Clock): Outcome {
  const status = step.status === 'failed' || step.status === 'cancelled' ? step.status : 'succeeded';
  const message = clip(renderText(step.message ?? '', scope), 2000);
  const row = openRow(rc, step, path, clock.t);
  closeRow(row, 'succeeded', clock.t, { output: { status, message } });
  setScope(scope, step.id, row);
  return { kind: 'stopped', status, message };
}

function loopItems(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (v === null || v === undefined || v === '') return [];
  if (typeof v === 'string')
    return v
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  throw new Error(`Items must be a list (got ${typeof v === 'object' ? 'an object' : `the ${typeof v} ${stringify(v)}`})`);
}

function statusOf(o: Outcome): string {
  if (o.kind === 'done') return 'succeeded';
  if (o.kind === 'blocked') return 'waiting';
  if (o.kind === 'stopped') return o.status;
  return 'failed';
}

function minBlocked(outcomes: Outcome[]): Outcome | undefined {
  const times = outcomes.flatMap((o) => (o.kind === 'blocked' ? [o.wakeAt] : []));
  return times.length ? { kind: 'blocked', wakeAt: Math.min(...times) } : undefined;
}

async function runComposite(rc: RunCtx, step: IfStep | SwitchStep | ForEachStep | ParallelStep, path: string, scope: Scope, clock: Clock): Promise<Outcome> {
  const row = openRow(rc, step, path, clock.t);
  let o: Outcome;
  let output: unknown;
  let stage = 'Condition';
  try {
    if (step.kind === 'if') {
      const value = truthy(evaluate(step.condition, scope));
      const branch = value ? 'then' : 'else';
      row.state = { branch, value };
      output = { branch, value };
      stage = '';
      o = await walkList(rc, value ? step.then : step.else, path, scope, clock);
    } else if (step.kind === 'switch') {
      stage = 'Value';
      const value = stringify(evaluate(step.value, scope));
      const idx = step.cases.findIndex((c) => c.value === value);
      const chosen = idx >= 0 ? step.cases[idx] : undefined;
      row.state = { case: idx, value };
      output = { value, case: chosen ? chosen.label || chosen.value : 'default' };
      stage = '';
      o = await walkList(rc, chosen ? chosen.steps : step.default, path, scope, clock);
    } else if (step.kind === 'foreach') {
      stage = 'Items';
      const items = loopItems(evaluate(step.items, scope));
      if (items.length > WORKFLOW_LIMITS.maxForEachItems) throw new Error(`${items.length} items (at most ${WORKFLOW_LIMITS.maxForEachItems})`);
      row.state = { items: toJson(items, 4 * 1024 * 1024) };
      stage = '';
      const concurrency = Math.min(WORKFLOW_LIMITS.maxConcurrency, Math.max(1, Math.trunc(step.concurrency ?? 1)));
      const body = (step.steps ?? []).filter((s) => !s.disabled);
      const lastId = body[body.length - 1]?.id;
      const workers: Clock[] = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => ({ t: clock.t + int(0, 3) }));
      const outcomes: Outcome[] = [];
      const results: Array<{ index: number; item: unknown; status: string; error: string | null; output: unknown }> = [];
      for (let i = 0; i < items.length; i++) {
        const worker = workers.reduce((a, b) => (b.t < a.t ? b : a));
        const iterScope: Scope = { ...scope, steps: { ...(scope.steps as Json) }, item: items[i], index: i };
        const io = await walkList(rc, step.steps, `${path}[${i}]`, iterScope, worker);
        outcomes.push(io);
        const last = lastId ? ((iterScope.steps as Record<string, { output?: unknown }>)[lastId]?.output ?? null) : null;
        results.push({ index: i, item: items[i], status: statusOf(io), error: io.kind === 'failed' ? io.error : null, output: last });
        if (io.kind === 'failed' || io.kind === 'stopped') break;
      }
      clock.t = Math.max(clock.t, ...workers.map((w) => w.t));
      output = { count: items.length, succeeded: results.filter((r) => r.status === 'succeeded').length, failed: results.filter((r) => r.status === 'failed').length, results };
      const firstFailure = outcomes.findIndex((x) => x.kind === 'failed');
      o =
        (firstFailure >= 0 ? failed(`Item ${firstFailure + 1}: ${(outcomes[firstFailure] as { error: string }).error}`) : undefined) ??
        outcomes.find((x) => x.kind === 'stopped') ??
        minBlocked(outcomes) ??
        DONE;
    } else {
      row.state = { branches: step.branches.length };
      stage = '';
      const clocks: Clock[] = step.branches.map(() => ({ t: clock.t + int(0, 2) }));
      const outcomes: Outcome[] = [];
      for (let i = 0; i < step.branches.length; i++) outcomes.push(await walkList(rc, step.branches[i]!.steps, path, scope, clocks[i]!));
      clock.t = Math.max(clock.t, ...clocks.map((c) => c.t));
      output = { branches: step.branches.map((b, i) => ({ name: b.name, status: statusOf(outcomes[i]!) })) };
      o = outcomes.find((x) => x.kind === 'failed') ?? outcomes.find((x) => x.kind === 'stopped') ?? minBlocked(outcomes) ?? DONE;
    }
  } catch (err) {
    const msg = stage ? `${stage}: ${errorMessage(err)}` : errorMessage(err);
    closeRow(row, 'failed', clock.t, { error: clip(msg) });
    setScope(scope, step.id, row);
    return failed(`${stepTitle(step)}: ${msg}`);
  }
  if (o.kind === 'blocked') return o;
  clock.t += int(1, 4);
  closeRow(row, o.kind === 'failed' ? 'failed' : 'succeeded', clock.t, { output: toJson(output), error: o.kind === 'failed' ? clip(o.error) : null });
  setScope(scope, step.id, row);
  return o;
}

// ------------------------------------------------------------------ what the actions see

const ERROR_LINES: Record<string, string[]> = {
  payments: [
    'Post "https://api.stripe.com/v1/charges": context deadline exceeded',
    'Post "https://api.stripe.com/v1/charges": context deadline exceeded',
    'charge failed: card processor returned 503',
    'circuit breaker "stripe" is open',
  ],
  search: ['elasticsearch.ConnectionTimeout: Connection timed out', 'elasticsearch.ConnectionTimeout: Connection timed out', 'search query failed: upstream returned 504', 'thread pool [search] queue is full'],
  checkout: ['payment authorization failed: payments returned 503', 'payment authorization failed: payments returned 503', 'POST /api/checkout failed after 3 retries'],
};
const GENERIC_ERRORS = ['upstream connect error or disconnect/reset before headers', 'context canceled', 'redis: connection pool timeout'];

/** Error log lines per minute a service writes at `t`, from what happened to it then. */
function errorRate(w: World, service: string, t: number): number {
  const s = service.toLowerCase();
  let rate = 0.08;
  for (const a of w.alerts) {
    if ((a.serviceName ?? '').toLowerCase() !== s || t < a.createdAt - 6 * MIN || t > (a.resolvedAt ?? Infinity)) continue;
    rate += a.severity === 'critical' ? 210 : a.severity === 'high' ? 40 : a.severity === 'warning' ? 2 : 0;
  }
  if (t >= w.outageAt) rate += s === 'payments' ? 45 : s === 'checkout' ? 14 : 0;
  if (s === 'search' && w.searchSlow.some((p) => t >= p.from && t <= p.to)) rate += 22;
  for (const periods of w.monitorDown.values()) for (const p of periods) if (p.service === s && t >= p.from && t <= p.to) rate += 30;
  return rate;
}

function errorCount(w: World, service: string, t: number, windowMin: number): number {
  let total = 0;
  for (let m = 0; m < Math.max(1, Math.round(windowMin)); m++) total += errorRate(w, service, t - m * MIN - 30 * SEC);
  return Math.round(total * between(0.85, 1.15));
}

const serviceOf = (query: string) => /service:([\w.-]+)/i.exec(query)?.[1]?.toLowerCase() ?? '';

function onCallNow(w: World, t: number, scheduleIds: string[]): Json {
  const chosen = w.schedules.filter((s) => !scheduleIds.length || scheduleIds.includes(s.id)).sort((a, b) => a.name.localeCompare(b.name));
  const out = chosen.map((s) => ({
    id: s.id,
    name: s.name,
    users: onCallAt({ timezone: s.timezone, layers: s.layers }, s.overrides, new Date(t)).map((id) => ({ id, name: w.userNames.get(id) ?? 'Unknown user' })),
  }));
  const openAlerts = w.alerts.filter((a) => a.createdAt <= t && (a.resolvedAt ?? Infinity) > t).length;
  const activeIncidents = w.incidents.filter((i) => i.createdAt <= t && (i.resolvedAt ?? Infinity) > t).length;
  const text = [
    ...out.map((s) => `${s.name}: ${s.users.map((u) => u.name).join(', ') || 'nobody'}`),
    `${plural(openAlerts, 'open alert')}, ${plural(activeIncidents, 'active incident')}`,
  ].join('\n');
  return { schedules: out, text, openAlerts, activeIncidents };
}

function matchesExpect(status: number, expect: string): boolean {
  return (expect || '2xx')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .some((p) => {
      if (/^\dxx$/.test(p)) return Math.floor(status / 100) === Number(p[0]);
      const range = /^(\d{3})\s*-\s*(\d{3})$/.exec(p);
      if (range) return status >= Number(range[1]) && status <= Number(range[2]);
      return Number(p) === status;
    });
}

interface FakeResponse {
  status: number;
  body: unknown;
  ms: number;
  html?: boolean;
}

/** The shop, flag service and payments admin as they answered at `t`. */
function fakeHttp(w: World, method: string, url: URL, body: unknown, t: number): FakeResponse {
  const path = url.pathname;
  const shop = new URL(w.kit.shopUrl);
  if (url.origin === shop.origin) {
    if (path === '/') return { status: 200, body: '<!doctype html><html><head><title>Acme Shop</title></head><body><h1>Acme Shop</h1>…', ms: between(40, 120), html: true };
    if (path === '/api/health') return { status: 200, body: { status: 'ok', version: '2.14.0', database: 'ok' }, ms: between(35, 90) };
    if (path === '/api/search') {
      if (w.searchSlow.some((p) => t >= p.from && t <= p.to)) return { status: 504, body: { error: 'upstream request timeout' }, ms: between(4900, 5100) };
      return { status: 200, body: { query: url.searchParams.get('q'), results: 24 }, ms: between(460, 640) };
    }
    if (path === '/api/payments/health') {
      const down = t >= w.outageAt || [...w.monitorDown.values()].some((ps) => ps.some((p) => p.service === 'payments' && t >= p.from && t <= p.to));
      return down
        ? { status: 503, body: { status: 'unavailable', error: 'card processor timed out' }, ms: between(900, 1300) }
        : { status: 200, body: { status: 'ok', processor: 'stripe' }, ms: between(60, 140) };
    }
    return { status: 404, body: { error: 'not found' }, ms: between(5, 20) };
  }
  const rel = path.replace(/^\/(flag-service|payments-admin)/, '');
  if (path.startsWith('/flag-service/')) {
    const key = decodeURIComponent(rel.replace(/^\/flags\//, ''));
    const enabled = (body as Json | null)?.enabled;
    return { status: 200, body: { key, enabled: typeof enabled === 'boolean' ? enabled : true, updatedAt: iso(t) }, ms: between(40, 110) };
  }
  if (path.startsWith('/payments-admin/') && rel === '/routing' && method === 'POST') {
    const b = (body ?? {}) as Json;
    return { status: 200, body: { processor: b.processor ?? 'adyen', percent: b.percent ?? 100, previous: 'stripe', changeId: `chg_${hex(10)}` }, ms: between(180, 420) };
  }
  return { status: 404, body: { error: 'not found' }, ms: between(5, 20) };
}

function logLines(w: World, service: string, count: number, t: number, windowMin: number): Json[] {
  const vocabulary = ERROR_LINES[service] ?? GENERIC_ERRORS;
  const pod = `${service || 'app'}-${hex(9)}`;
  const span = Math.min(windowMin * MIN, Math.max(MIN, count * 4 * SEC));
  return Array.from({ length: count }, () => t - between(0, span))
    .sort((a, b) => b - a)
    .map((ts) => ({
      timestamp: iso(ts),
      status: 'error',
      service: service || 'unknown',
      host: `${pod}-${hex(5)}`,
      message: pickOne(vocabulary),
      traceId: hex(32),
    }));
}

/** Default results of every action the demo workflows use, consistent with the demo's history. */
async function fakeAction(rc: RunCtx, step: ActionStep, path: string, inputs: Json, at: number): Promise<ActResult> {
  const w = rc.world;
  const conn = step.connectionId ? w.connections.get(step.connectionId) : undefined;
  switch (step.action) {
    case 'opsvorn.query': {
      const window = Number(inputs.windowMinutes) || 15;
      const reducer = str(inputs.reducer) || 'avg';
      const service = serviceOf(str(inputs.query));
      const total = errorCount(w, service, at, window);
      const value = reducer === 'sum' || reducer === 'count' ? total : Math.round((total / window) * 100) / 100;
      return {
        output: { value, series: [{ label: str(inputs.query).slice(0, 120), group: '', value }], warnings: [] },
        logs: [['info', `${reducer} over ${window} min: ${value}`]],
        ms: between(40, 160),
      };
    }
    case 'opsvorn.logs.search': {
      const window = Number(inputs.windowMinutes) || 15;
      const limit = Math.max(1, Math.min(1000, Number(inputs.limit) || 50));
      const service = serviceOf(str(inputs.query));
      const lines = logLines(w, service, Math.min(limit, errorCount(w, service, at, window)), at, window);
      const counts = new Map<string, number>();
      for (const l of lines) counts.set(str(l.message).slice(0, 160), (counts.get(str(l.message).slice(0, 160)) ?? 0) + 1);
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([message, count]) => ({ message, count }));
      return { output: { count: lines.length, logs: lines, top }, ms: between(60, 220) };
    }
    case 'opsvorn.changes.recent': {
      const window = Number(inputs.windowMinutes) || 180;
      const kinds = list(inputs.kinds).map(str).filter(Boolean);
      const service = str(inputs.service).toLowerCase();
      const found = w.changes
        .filter((c) => c.ts <= at && c.ts >= at - window * MIN && (!kinds.length || kinds.includes(c.kind)) && (!service || (c.service ?? '').toLowerCase() === service))
        .sort((a, b) => b.ts - a.ts)
        .slice(0, Math.max(1, Number(inputs.limit) || 10));
      const changes = found.map((c) => ({ at: iso(c.ts), kind: c.kind, title: c.title, service: c.service, env: c.env, version: c.version, author: c.author, url: c.url, source: c.source, tags: c.tags }));
      return { output: { count: changes.length, changes }, ms: between(15, 60) };
    }
    case 'opsvorn.changes.record': {
      const tags: Record<string, string> = {};
      for (const [k, v] of Object.entries((inputs.tags as Json | null) ?? {})) tags[k] = str(v);
      const change: ChangeEventInput = {
        timestamp: at,
        kind: (str(inputs.kind) || 'custom') as ChangeEventInput['kind'],
        title: str(inputs.title).slice(0, 300),
        text: str(inputs.text) || undefined,
        service: str(inputs.service) || undefined,
        tags: { ...tags, workflow: rc.workflowName },
        source: 'workflow',
        url: runUrl(w.kit.ctx, rc.id),
        author: `Workflow: ${rc.workflowName}`,
        alertType: 'info',
        dedupKey: `wf:${rc.id}:${path}`,
      };
      await recordChangeEvents(w.kit.ctx, [change]);
      w.changes.push({ ts: at, kind: change.kind, title: change.title, service: change.service ?? null, env: null, version: null, author: change.author ?? null, url: change.url ?? null, source: 'workflow', tags: change.tags });
      return { output: { recorded: true }, ms: between(8, 30) };
    }
    case 'opsvorn.oncall':
      return { output: onCallNow(w, at, list(inputs.scheduleIds).map(str).filter(Boolean)), ms: between(10, 40) };
    case 'opsvorn.notify': {
      const results = list(inputs.channelIds)
        .map(str)
        .filter((id) => w.channelNames.has(id))
        .map((channelId) => ({ channelId, name: w.channelNames.get(channelId)!, ok: true, skipped: false, error: null }));
      return { output: { sent: results.length, failed: 0, results }, ms: between(60, 260) };
    }
    case 'opsvorn.alert.note': {
      const alertId = Number(str(inputs.alertId).replace(/^#/, ''));
      const message = str(inputs.message);
      await w.kit.ctx.db.insert(alertLogs).values({
        alertId,
        event: 'note',
        message: `Workflow: ${rc.workflowName}: ${message}`,
        userId: null,
        meta: { workflowId: rc.workflowId, workflowRunId: rc.id },
        createdAt: new Date(at),
      });
      return { output: { alertId }, ms: between(6, 25) };
    }
    case 'opsvorn.incident.note': {
      const incidentId = str(inputs.incident);
      const url = str(inputs.url);
      const body = str(inputs.body);
      const meta = url ? { url, title: url, kind: guessLinkKind(url) } : {};
      const entryId = await addTimeline(w.kit.ctx.db, incidentId, { type: url ? 'link' : 'note', body: url ? body.trim() || url : body, meta, system: false, authorId: null, at: new Date(at) });
      if (entryId && inputs.starred === true) await w.kit.ctx.db.update(incidentTimeline).set({ starred: true }).where(eq(incidentTimeline.id, entryId));
      return { output: { incidentId, entryId }, ms: between(8, 30) };
    }
    case 'opsvorn.monitor.check': {
      const down = w.monitorDown.get(str(inputs.monitorId))?.find((p) => at >= p.from && at <= p.to);
      const status = down ? 'down' : 'up';
      const message = down ? down.message : '200 - OK';
      const latencyMs = down ? int(900, 1300) : int(60, 240);
      return { output: { dispatched: true, status, message, latencyMs }, logs: [['info', `Check result: ${status}${message ? ` (${message})` : ''}`]], ms: latencyMs + between(20, 80) };
    }
    case 'http.request': {
      const method = (str(inputs.method) || 'GET').toUpperCase();
      const raw = str(inputs.url);
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : `${(conn?.baseUrl ?? '').replace(/\/+$/, '')}/${raw.replace(/^\/+/, '')}`);
      for (const [k, v] of Object.entries((inputs.query as Json | null) ?? {})) url.searchParams.set(k, str(v));
      const res = fakeHttp(w, method, url, inputs.body ?? null, at);
      const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
      const headers = { 'content-type': res.html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)), date: new Date(at + res.ms).toUTCString() };
      const durationMs = Math.round(res.ms);
      const output = { status: res.status, ok: res.status >= 200 && res.status < 300, headers, body: res.body, durationMs };
      const logs: Array<[Level, string]> = [['info', `${method} ${url.origin}${url.pathname} → ${res.status} in ${durationMs} ms`]];
      const expect = str(inputs.expectStatus) || '2xx';
      if (matchesExpect(res.status, expect)) return { output, logs, ms: res.ms };
      const b = res.body as Json | null;
      const msg = typeof b === 'object' && b ? str(b.error ?? b.message) : '';
      return { output, logs, ms: res.ms, error: `HTTP ${res.status} (expected ${expect})${msg ? `: ${msg}` : ''}`, retryable: res.status >= 500 || res.status === 429 || res.status === 408 };
    }
    case 'slack.message':
      return { output: { ok: true, ts: null, channel: null }, logs: [['info', 'Posted to the webhook channel']], ms: between(90, 300) };
    case 'github.issue': {
      const repo = str(inputs.repository);
      const number = w.issueNumber++;
      return { output: { number, url: `https://github.com/${repo}/issues/${number}` }, logs: [['info', `Created ${repo}#${number}`]], ms: between(400, 900) };
    }
    case 'k8s.restart': {
      const name = str(inputs.name);
      const kind = str(inputs.kind) || 'deployment';
      const namespace = str(inputs.namespace) || conn?.namespace || 'default';
      if (!DEPLOYMENTS.includes(name)) return { error: `Kubernetes returned HTTP 404: ${kind}s.apps "${name}" not found`, retryable: false, ms: between(30, 90) };
      return { output: { kind, name, namespace, restartedAt: iso(at) }, logs: [['info', `Restarted ${kind} ${namespace}/${name}`]], ms: between(120, 380) };
    }
    case 'util.set':
      return { output: (inputs.values as Json | null) ?? {}, ms: 1 };
    case 'util.log':
      return { output: { message: str(inputs.message) }, logs: [['info', str(inputs.message)]], ms: 1 };
    default:
      return { output: {}, ms: between(20, 80) };
  }
}

// ------------------------------------------------------------------ loading the demo's history

/** Moves a rotation's first handoff back by whole cycles, so history has people on call too. */
function shiftLayer(layer: ScheduleLayer, timezone: string, before: number): ScheduleLayer {
  const start = DateTime.fromISO(layer.startAt, { zone: timezone || 'UTC' });
  if (!start.isValid || start.toMillis() <= before) return layer;
  const units = Math.max(1, Math.floor(layer.shiftLength || 1)) * Math.max(1, layer.participants.length);
  const key = layer.rotationType === 'hourly' ? 'hours' : layer.rotationType === 'daily' ? 'days' : 'weeks';
  let t = start;
  while (t.toMillis() > before) t = t.minus({ [key]: units });
  return { ...layer, startAt: t.toUTC().toISO()! };
}

interface MonitorInfo {
  id: string;
  name: string;
  type: string;
  tags: string[];
  message: string;
  service: { id: string; name: string; tier: string | null } | null;
}

interface History {
  world: World;
  monitors: Map<string, MonitorInfo>;
  /** Down transitions of monitors, oldest first. */
  monitorDowns: Array<{ monitorId: string; at: number; previous: string; message: string }>;
  incidentRows: Array<typeof incidents.$inferSelect>;
  alertIds: number[];
}

async function loadHistory(kit: DemoKit, acmeUrl: string): Promise<History> {
  const db = kit.ctx.db;
  const now = Date.now();
  const since = now - 32 * DAY;
  const userRows = await db.select({ id: users.id, name: users.name, email: users.email }).from(users);
  const userNames = new Map(userRows.map((u) => [u.id, u.name]));
  const person = (id: string): Person => {
    const u = userRows.find((x) => x.id === id);
    return { id, name: u?.name ?? 'Someone', email: u?.email ?? '' };
  };
  const p = kit.story.people;
  const people = { ada: person(p.ada.id), grace: person(p.grace.id), alan: person(p.alan.id), katherine: person(p.katherine.id) };

  const channelRows = await db.select({ id: channels.id, name: channels.name }).from(channels);
  const serviceRows = await db.select({ id: services.id, name: services.name }).from(services);
  const defs = await db.select({ service: serviceDefinitions.service, oncallServiceId: serviceDefinitions.oncallServiceId, tier: serviceDefinitions.tier }).from(serviceDefinitions);
  const serviceInfo = (id: string | null) => {
    const s = id ? serviceRows.find((x) => x.id === id) : undefined;
    if (!s) return null;
    const def = defs.find((d) => d.oncallServiceId === s.id) ?? defs.find((d) => d.service === s.name);
    return { id: s.id, name: s.name, tier: def?.tier ?? null };
  };

  const alertRows = await db
    .select({ id: alerts.id, summary: alerts.summary, severity: alerts.severity, serviceId: alerts.serviceId, createdAt: alerts.createdAt, resolvedAt: alerts.resolvedAt })
    .from(alerts)
    .where(gte(alerts.createdAt, new Date(since)))
    .orderBy(alerts.createdAt);
  const alertInfo: AlertInfo[] = alertRows.map((a) => ({
    id: a.id,
    summary: a.summary,
    severity: a.severity,
    serviceName: serviceInfo(a.serviceId)?.name ?? null,
    createdAt: a.createdAt.getTime(),
    resolvedAt: a.resolvedAt?.getTime() ?? null,
  }));

  const incidentRows = (await db.select().from(incidents).where(gte(incidents.createdAt, new Date(since))).orderBy(incidents.createdAt)).filter((i) => i.state !== null);
  const searchSlow = incidentRows
    .filter((i) => /search/i.test(i.title) && /slow/i.test(i.title))
    .map((i) => ({ from: i.createdAt.getTime() - 12 * MIN, to: i.resolvedAt?.getTime() ?? now }));

  const monitorRows = await db.select({ id: monitors.id, name: monitors.name, type: monitors.type, tags: monitors.tags, serviceId: monitors.serviceId, message: monitors.lastMessage }).from(monitors);
  const monitorMap = new Map<string, MonitorInfo>(
    monitorRows.map((m) => [m.id, { id: m.id, name: m.name, type: m.type, tags: (m.tags ?? []) as string[], message: m.message ?? '', service: serviceInfo(m.serviceId) }]),
  );
  const events = await db.select().from(monitorEvents).where(gte(monitorEvents.createdAt, new Date(since))).orderBy(monitorEvents.createdAt);
  const monitorDown = new Map<string, Array<{ from: number; to: number; message: string; service: string }>>();
  const monitorDowns: History['monitorDowns'] = [];
  for (const [i, e] of events.entries()) {
    if (e.toStatus !== 'down' || e.fromStatus === 'down') continue;
    const m = monitorMap.get(e.monitorId);
    if (!m) continue;
    const next = events.slice(i + 1).find((x) => x.monitorId === e.monitorId && x.toStatus !== 'down');
    const service = (m.service?.name ?? ['payments', 'search', 'checkout'].find((s) => m.name.toLowerCase().includes(s)) ?? '').toLowerCase();
    const period = { from: e.createdAt.getTime(), to: next?.createdAt.getTime() ?? now, message: e.message ?? '', service };
    monitorDown.set(e.monitorId, [...(monitorDown.get(e.monitorId) ?? []), period]);
    monitorDowns.push({ monitorId: e.monitorId, at: period.from, previous: e.fromStatus ?? 'up', message: e.message ?? '' });
  }

  const overrideRows = await db.select().from(scheduleOverrides);
  const scheduleRows = await db.select().from(schedules);
  const scheduleList = scheduleRows.map((s) => ({
    id: s.id,
    name: s.name,
    timezone: s.timezone,
    layers: ((s.layers ?? []) as ScheduleLayer[]).map((l) => shiftLayer(l, s.timezone, since)),
    overrides: overrideRows
      .filter((o) => o.scheduleId === s.id)
      .map((o) => ({ type: o.type, userId: o.userId, replacesUserId: o.replacesUserId, startAt: o.startAt, endAt: o.endAt })),
  }));

  const changeRows = await db
    .select({ ts: changeEvents.ts, kind: changeEvents.kind, title: changeEvents.title, service: changeEvents.service, env: changeEvents.env, version: changeEvents.version, author: changeEvents.author, url: changeEvents.url, source: changeEvents.source, tags: changeEvents.tags })
    .from(changeEvents)
    .where(gte(changeEvents.ts, new Date(since)));

  const world: World = {
    kit,
    now,
    outageAt: kit.start - 34 * MIN,
    acmeUrl,
    people,
    userNames,
    channelNames: new Map(channelRows.map((c) => [c.id, c.name])),
    connections: new Map(),
    changes: changeRows.map((c) => ({ ...c, ts: c.ts.getTime(), tags: (c.tags ?? {}) as Record<string, string> })),
    alerts: alertInfo,
    incidents: incidentRows.map((i) => ({ createdAt: i.createdAt.getTime(), resolvedAt: i.resolvedAt?.getTime() ?? null })),
    schedules: scheduleList,
    monitorDown,
    searchSlow,
    issueNumber: 409,
  };
  return { world, monitors: monitorMap, monitorDowns, incidentRows, alertIds: alertRows.map((a) => a.id) };
}

// ------------------------------------------------------------------ simulated runs

interface WfInfo {
  id: string;
  name: string;
  createdAt: number;
  /** Versions with the time they were saved, oldest first. */
  versions: Array<{ version: number; def: WorkflowDefinition; from: number }>;
}

function versionAt(wf: WfInfo, t: number): WfInfo['versions'][number] {
  let v = wf.versions[0]!;
  for (const x of wf.versions) if (x.from <= t) v = x;
  return v;
}

type TriggerKind = 'manual' | 'alert' | 'incident' | 'monitor' | 'schedule' | 'webhook';

interface RunSpec {
  wf: WfInfo;
  /** When the trigger fired (or the person clicked Run). */
  at: number;
  kind: TriggerKind;
  triggerKey: string | null;
  /** The complete `trigger` the run sees, `inputs` included. */
  trigger: Json;
  alertId?: number | null;
  incidentId?: string | null;
  startedBy?: Person | null;
  scenario?: Scenario;
}

interface SimResult {
  id: string;
  status: string;
  spec: RunSpec;
  run: typeof workflowRuns.$inferInsert;
  steps: Array<typeof workflowSteps.$inferInsert>;
  approvals: Array<typeof workflowApprovals.$inferInsert>;
}

const dt = (t: number | null | undefined) => (t === null || t === undefined ? null : new Date(t));

/** Runs a workflow version against the simulated world, the way the engine would have run it at `spec.at`. */
async function simulate(world: World, spec: RunSpec, number: number): Promise<SimResult> {
  const id = crypto.randomUUID();
  const v = versionAt(spec.wf, spec.at);
  const createdAt = spec.kind === 'manual' ? spec.at : spec.at + int(40, 600);
  const startedAt = createdAt + int(8, 120);
  const trigger = (toJson(spec.trigger, 256 * 1024) ?? {}) as Json;
  const rc: RunCtx = { world, id, workflowId: spec.wf.id, workflowName: spec.wf.name, scenario: spec.scenario ?? {}, rows: [], approvals: [] };
  const scope: Scope = {
    trigger,
    inputs: trigger.inputs && typeof trigger.inputs === 'object' ? trigger.inputs : {},
    run: { id, number, url: runUrl(world.kit.ctx, id), triggerKind: spec.kind, startedBy: spec.startedBy?.name ?? null },
    workflow: { id: spec.wf.id, name: spec.wf.name, version: v.version },
    steps: {},
    now: iso(startedAt),
  };
  const clock: Clock = { t: startedAt };
  let o: Outcome;
  try {
    o = await walkList(rc, v.def.steps, '', scope, clock);
  } catch (err) {
    o = failed(`Internal error: ${errorMessage(err)}`);
  }
  let status: string;
  let error: string | null = null;
  let wakeAt: number | null = null;
  if (o.kind === 'done') status = 'succeeded';
  else if (o.kind === 'stopped') {
    status = o.status;
    error = o.status === 'succeeded' ? null : o.message || (o.status === 'failed' ? 'Stopped with a failure' : 'Stopped');
  } else if (o.kind === 'failed') {
    status = o.status;
    error = clip(o.error);
  } else {
    status = 'waiting';
    wakeAt = o.wakeAt;
  }
  const finishedAt = status === 'waiting' ? null : clock.t + int(2, 12);
  if (finishedAt !== null) {
    for (const r of rc.rows) {
      if (r.status !== 'running' && r.status !== 'waiting') continue;
      Object.assign(r, { status: 'cancelled', finishedAt, wakeAt: null, durationMs: Math.max(0, finishedAt - (r.startedAt ?? finishedAt)) });
    }
  }
  const closed = (a: SimApproval) => finishedAt !== null && a.status === 'pending';
  return {
    id,
    status,
    spec,
    run: {
      id,
      number,
      workflowId: spec.wf.id,
      version: v.version,
      status,
      triggerKind: spec.kind,
      triggerKey: spec.triggerKey,
      trigger,
      startedBy: spec.startedBy?.id ?? null,
      startedByName: spec.startedBy?.name ?? null,
      alertId: spec.alertId ?? null,
      incidentId: spec.incidentId ?? null,
      error,
      wakeAt: dt(wakeAt),
      createdAt: new Date(createdAt),
      startedAt: new Date(startedAt),
      finishedAt: dt(finishedAt),
      updatedAt: new Date(finishedAt ?? clock.t),
    },
    steps: rc.rows.map((r) => ({
      runId: id,
      path: r.path,
      stepId: r.stepId,
      kind: r.kind,
      action: r.action,
      name: r.name,
      status: r.status,
      attempt: r.attempt,
      input: r.input ?? null,
      output: r.output ?? null,
      state: (r.state ?? {}) as Json,
      error: r.error,
      handled: r.handled,
      logs: r.logs,
      wakeAt: dt(r.wakeAt),
      startedAt: dt(r.startedAt),
      finishedAt: dt(r.finishedAt),
      durationMs: r.durationMs,
    })),
    approvals: rc.approvals.map((a) => ({
      runId: id,
      workflowId: spec.wf.id,
      path: a.path,
      stepId: a.stepId,
      title: a.title,
      message: a.message,
      approverIds: a.approverIds,
      channelIds: a.channelIds,
      status: closed(a) ? 'cancelled' : a.status,
      onTimeout: a.onTimeout,
      decidedBy: a.decidedBy,
      decidedByName: a.decidedByName,
      comment: a.comment ?? '',
      decidedAt: dt(closed(a) ? finishedAt : a.decidedAt),
      expiresAt: new Date(a.expiresAt),
      createdAt: new Date(a.createdAt),
    })),
  };
}

async function inChunks<T>(items: T[], size: number, insert: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += size) await insert(items.slice(i, i + size));
}

/** What `opsvorn.query` answers, for scenarios that need a specific value. */
function queryResult(value: number, query: string, window: number, reducer = 'sum'): ActResult {
  return {
    output: { value, series: [{ label: query.slice(0, 120), group: '', value }], warnings: [] },
    logs: [['info', `${reducer} over ${window} min: ${value}`]],
    ms: between(40, 160),
  };
}

const slackDown = (): ActResult => ({
  error: 'Slack returned HTTP 503: service_unavailable',
  retryable: true,
  output: { status: 503, body: 'service_unavailable' },
  ms: between(180, 700),
});

/** Weekdays' 09:00 UTC (the on-call summary schedule) between two times. */
function weekdayMornings(from: number, to: number): number[] {
  const out: number[] = [];
  let d = DateTime.fromMillis(from, { zone: 'UTC' }).startOf('day').set({ hour: 9 });
  while (d.toMillis() <= to) {
    if (d.toMillis() >= from && d.weekday <= 5) out.push(d.toMillis());
    d = d.plus({ days: 1 });
  }
  return out;
}

/** The alert as a trigger saw it when `event` happened (later acks and resolutions not known yet). */
function alertAsOf(payload: Json, event: 'created' | 'acknowledged' | 'resolved'): Json {
  const alert = { ...((payload.alert ?? {}) as Json) };
  if (event === 'created') Object.assign(alert, { status: 'triggered', acknowledgedAt: null, resolvedAt: null });
  else if (event === 'acknowledged') Object.assign(alert, { status: 'acknowledged', resolvedAt: null });
  else alert.status = 'resolved';
  return { ...payload, event, alert };
}

function accepts(def: WorkflowDefinition, kind: string, event: string, payload: Json): boolean {
  if (triggerRejects(def.trigger, kind, event, payload)) return false;
  if (!def.trigger.condition?.trim()) return true;
  try {
    return conditionHolds(def.trigger.condition, payload);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ the seed

interface Saved {
  workflow: { id: string; name: string; version: number; definition: WorkflowDefinition };
  issues: Array<{ target?: string; message: string; level: string }>;
}

interface Platform {
  url: string;
  server: http.Server;
}

export const seed: DemoSeed = async (kit) => {
  rand = mulberry32(20261214);
  const platform = await startPlatformApi();
  try {
    return await seedWorkflows(kit, platform);
  } catch (err) {
    platform.server.closeAllConnections();
    platform.server.close();
    throw err;
  }
};

const STOREFRONT_PATHS = ['/', '/api/health', '/api/search?q=running+shoes', '/api/payments/health'];

async function seedWorkflows(kit: DemoKit, platform: Platform): Promise<DemoPillar> {
  const db = kit.ctx.db;
  const acme = platform.url;
  const history = await loadHistory(kit, acme);
  const w = history.world;
  const now = w.now;
  const { ada, grace, alan, katherine } = w.people;
  const opsChannelId = kit.story.opsChannelId;
  const [paymentsChannel] = await db.select({ id: channels.id }).from(channels).where(eq(channels.name, 'Payments webhook'));
  const paymentsChannelId = paymentsChannel?.id ?? opsChannelId;

  // ---------------------------------------------------------------- connections (oldest first: templates use the first of each kind)
  const connectionSpecs: Array<{ key: string; name: string; kind: string; description: string; config: Json; secrets: Record<string, string> }> = [
    { key: 'flags', name: 'Flag service', kind: 'http', description: 'Feature flags of the storefront.', config: { baseUrl: `${acme}/flag-service`, authType: 'none' }, secrets: {} },
    { key: 'shop', name: 'Acme shop API', kind: 'http', description: 'The public storefront and its health endpoints.', config: { baseUrl: kit.shopUrl, authType: 'none' }, secrets: {} },
    {
      key: 'paymentsAdmin',
      name: 'Payments admin API',
      kind: 'http',
      description: 'Card processor routing (internal, bearer token).',
      config: { baseUrl: `${acme}/payments-admin`, authType: 'bearer' },
      secrets: { token: `demo-payments-admin-${hex(16)}` },
    },
    {
      key: 'k8s',
      name: 'shop-prod cluster',
      kind: 'kubernetes',
      description: 'Production Kubernetes cluster; restarts deployments in the shop namespace.',
      config: { apiUrl: `${acme}/k8s`, namespace: 'shop' },
      secrets: { token: `demo-service-account-${hex(16)}` },
    },
    { key: 'github', name: 'GitHub (acme)', kind: 'github', description: 'Issues and Actions of the acme organization.', config: { apiUrl: `${acme}/github` }, secrets: { token: `demo-github-${hex(16)}` } },
    { key: 'slack', name: 'Slack #ops', kind: 'slack', description: 'Incoming webhook of the #ops channel.', config: { mode: 'webhook' }, secrets: { webhookUrl: `${acme}/slack/hooks/demo` } },
  ];
  const conn: Record<string, string> = {};
  for (const [i, c] of connectionSpecs.entries()) {
    const created = await kit.api<{ id: string }>('POST', '/workflows/connections', { name: c.name, kind: c.kind, description: c.description, config: c.config, secrets: c.secrets });
    const createdAt = now - 31 * DAY + i * 7 * MIN;
    await db
      .update(workflowConnections)
      .set({ createdBy: ada.id, createdAt: new Date(createdAt), updatedAt: new Date(createdAt) })
      .where(eq(workflowConnections.id, created.id));
    w.connections.set(created.id, { name: c.name, kind: c.kind, baseUrl: str(c.config.baseUrl ?? c.config.apiUrl), namespace: str(c.config.namespace), createdAt, lastUsedAt: null });
    conn[c.key] = created.id;
  }

  // ---------------------------------------------------------------- workflows
  const report = (name: string, issues: Saved['issues'] | undefined) => {
    for (const i of issues ?? []) if (i.level === 'error') kit.log(`Workflows demo: "${name}": ${i.message}`);
  };
  const create = async (body: Json): Promise<Saved['workflow']> => {
    const res = await kit.api<Saved>('POST', '/workflows', body);
    report(res.workflow.name, res.issues);
    return res.workflow;
  };
  const fromTemplate = async (key: string, patch: Json): Promise<Saved['workflow']> => {
    const res = await kit.api<Saved>('POST', `/workflows/templates/${key}`, {});
    report(res.workflow.name, res.issues);
    await kit.api('PATCH', `/workflows/${res.workflow.id}`, patch);
    return res.workflow;
  };

  const enrich = await fromTemplate('alert-enrichment', { enabled: true, team: 'SRE' });

  const restart = await fromTemplate('restart-on-error-rate', { team: 'Platform' });
  const restartV2: WorkflowDefinition = { ...restart.definition, trigger: { ...restart.definition.trigger, condition: "trigger.alert.summary | lower | matches('error|5xx')" } };
  const restartSaved = await kit.api<Saved>('PUT', `/workflows/${restart.id}`, { name: restart.name, definition: restartV2, baseVersion: 1, note: 'Also match 5xx alerts', enabled: true });
  report(restart.name, restartSaved.issues);

  const recheck = await create({
    name: 'Re-check monitors that go down',
    description: 'Waits 30 seconds and checks again before telling #ops, so one-off blips stay quiet.',
    team: 'SRE',
    tags: ['monitors', 'noise'],
    definition: {
      trigger: { type: 'monitor', states: ['down'], condition: "trigger.monitor.type != 'heartbeat'" },
      steps: [
        { id: 'settle', kind: 'wait', name: 'Give it 30 seconds', seconds: 30 },
        { id: 'recheck', kind: 'action', name: 'Check again', action: 'opsvorn.monitor.check', inputs: { monitorId: '{{trigger.monitor.id}}', wait: true }, onError: 'continue' },
        {
          id: 'still_down',
          kind: 'if',
          name: 'Still down?',
          condition: "steps.recheck.output.status == 'down'",
          then: [
            {
              id: 'tell',
              kind: 'action',
              name: 'Tell #ops',
              action: 'slack.message',
              connectionId: conn.slack,
              inputs: { text: '{{trigger.monitor.name}} is still down after a re-check: {{steps.recheck.output.message}}\n{{trigger.monitor.url}}' },
              retry: { attempts: 2, backoffSec: 5 },
            },
          ],
          else: [{ id: 'recovered', kind: 'stop', name: 'Recovered on its own', status: 'succeeded', message: '{{trigger.monitor.name}} was up again 30 seconds later; nobody was told.' }],
        },
      ],
      settings: { maxConcurrentRuns: 5 },
    } satisfies WorkflowDefinition,
  });

  const followUp = await create({
    name: 'Open a follow-up issue for resolved incidents',
    description: 'Creates the post-incident checklist in the service repository and links it on the incident.',
    team: 'SRE',
    tags: ['incidents', 'github'],
    definition: {
      trigger: { type: 'incident', events: ['resolved'], severities: ['SEV-1', 'SEV-2', 'SEV-3'] },
      steps: [
        {
          id: 'issue',
          kind: 'action',
          name: 'Open the follow-up issue',
          action: 'github.issue',
          connectionId: conn.github,
          inputs: {
            repository: "acme/{{ trigger.incident.serviceNames | first | default('shop') | lower | replace(' ', '-') }}",
            title: 'Follow-ups for {{trigger.incident.key}}: {{trigger.incident.title}}',
            body: [
              '{{trigger.incident.severity}} incident, declared {{trigger.incident.declaredAt}}, resolved {{trigger.incident.resolvedAt}}.',
              'Incident: {{trigger.incident.url}}',
              '',
              '- [ ] Write the postmortem and schedule the review',
              '- [ ] Add or fix the alert that should have caught this earlier',
              '- [ ] Link the action items here',
            ].join('\n'),
            labels: ['incident-follow-up', '{{trigger.incident.severity | lower}}'],
          },
          retry: { attempts: 2, backoffSec: 10 },
        },
        {
          id: 'link',
          kind: 'action',
          name: 'Link it on the incident',
          action: 'opsvorn.incident.note',
          inputs: { incident: '{{trigger.incident.id}}', body: 'Follow-up issue {{steps.issue.output.url}}', url: '{{steps.issue.output.url}}' },
        },
      ],
    } satisfies WorkflowDefinition,
  });

  const summary = await fromTemplate('oncall-summary', { enabled: true, team: 'SRE' });

  const deploys = await create({
    name: 'Record deploys from CI',
    description: 'GitHub Actions calls this webhook after every production deploy; failed deploys are posted to #ops.',
    team: 'Platform',
    tags: ['deploys', 'ci'],
    definition: {
      trigger: { type: 'webhook' },
      steps: [
        {
          id: 'record',
          kind: 'action',
          name: 'Record the deploy',
          action: 'opsvorn.changes.record',
          inputs: {
            kind: 'deployment',
            title: "{{ trigger.body.status == 'success' ? 'Deployed' : 'Failed to deploy' }} {{trigger.body.service}} {{trigger.body.version}} to {{trigger.body.env}}",
            text: '{{trigger.body.commitMessage}} ({{trigger.body.author}})',
            service: '{{trigger.body.service}}',
            tags: { env: '{{trigger.body.env}}', version: '{{trigger.body.version}}', commit: '{{trigger.body.commit}}' },
          },
        },
        {
          id: 'deploy_failed',
          kind: 'if',
          name: 'Did the deploy fail?',
          condition: "trigger.body.status != 'success'",
          then: [
            {
              id: 'tell',
              kind: 'action',
              name: 'Tell #ops',
              action: 'slack.message',
              connectionId: conn.slack,
              inputs: { text: 'Deploy of {{trigger.body.service}} {{trigger.body.version}} to {{trigger.body.env}} failed ({{trigger.body.author}}): {{trigger.body.url}}' },
              retry: { attempts: 2, backoffSec: 5 },
            },
          ],
          else: [],
        },
      ],
    } satisfies WorkflowDefinition,
  });
  const hook = await kit.api<{ url: string; token: string; secret: string }>('POST', `/workflows/${deploys.id}/webhook`, { signing: true });

  const storefront = await create({
    name: 'Check storefront health',
    description: 'Calls the storefront pages and APIs, summarizes what fails and tells #ops.',
    team: 'SRE',
    tags: ['storefront', 'runbook'],
    runbook: true,
    definition: {
      trigger: {
        type: 'manual',
        inputs: [
          { key: 'paths', label: 'Paths to check', type: 'text', default: STOREFRONT_PATHS.join('\n'), help: 'One path per line, relative to the shop.' },
          { key: 'notify', label: 'Tell #ops when something fails', type: 'boolean', default: true },
        ],
      },
      steps: [
        {
          id: 'checks',
          kind: 'foreach',
          name: 'Check every path',
          items: 'inputs.paths',
          concurrency: 4,
          steps: [{ id: 'check', kind: 'action', name: 'Request the path', action: 'http.request', connectionId: conn.shop, inputs: { method: 'GET', url: '{{item}}' }, onError: 'continue', timeoutSec: 15 }],
        },
        {
          id: 'summary',
          kind: 'script',
          name: 'Summarize',
          code: [
            'const results = steps.checks.output.results;',
            'const ok = (r) => !!(r.output && r.output.ok);',
            "const lines = results.map((r) => (ok(r) ? 'OK   ' : 'FAIL ') + r.item + (r.output ? ' → ' + r.output.status + ' in ' + r.output.durationMs + ' ms' : ' → ' + r.error));",
            'const failing = results.filter((r) => !ok(r)).length;',
            "return { healthy: results.length - failing, failing, total: results.length, text: lines.join('\\n') };",
          ].join('\n'),
        },
        {
          id: 'alarm',
          kind: 'if',
          name: 'Anything failing?',
          condition: 'steps.summary.output.failing > 0 and inputs.notify',
          then: [
            {
              id: 'notify_ops',
              kind: 'action',
              name: 'Tell Ops',
              action: 'opsvorn.notify',
              inputs: {
                channelIds: [opsChannelId],
                title: 'Storefront check: {{steps.summary.output.failing}} of {{steps.summary.output.total}} paths failing',
                text: '{{steps.summary.output.text}}',
                url: '{{run.url}}',
              },
            },
          ],
          else: [],
        },
      ],
    } satisfies WorkflowDefinition,
  });

  const failover = await create({
    name: 'Fail over card payments',
    description: 'Moves card payments to the backup processor after a second person approves. Use when Stripe is failing.',
    team: 'Payments',
    tags: ['payments', 'failover', 'runbook'],
    runbook: true,
    definition: {
      trigger: {
        type: 'manual',
        inputs: [
          { key: 'processor', label: 'Fail over to', type: 'select', options: ['adyen', 'braintree'], default: 'adyen', required: true },
          { key: 'percent', label: 'Share of card payments (%)', type: 'number', default: 100, required: true },
          { key: 'reason', label: 'Why', type: 'text', required: true },
        ],
      },
      steps: [
        {
          id: 'health',
          kind: 'action',
          name: 'Check payments health',
          action: 'http.request',
          connectionId: conn.shop,
          inputs: { method: 'GET', url: '/api/payments/health' },
          onError: 'continue',
        },
        {
          id: 'errors',
          kind: 'action',
          name: 'Count payment errors',
          action: 'opsvorn.query',
          inputs: { source: 'logs', query: 'service:payments status:error', windowMinutes: 15, reducer: 'sum' },
          onError: 'continue',
        },
        {
          id: 'approve',
          kind: 'approval',
          name: 'Ask a second person',
          title: 'Move {{inputs.percent}}% of card payments to {{inputs.processor | capitalize}}?',
          message: [
            '{{run.startedBy}} asks to fail over: {{inputs.reason}}',
            'Payments health answered HTTP {{steps.health.output.status ?? "?"}}; {{steps.errors.output.value ?? "?"}} payment errors in the last 15 minutes.',
          ].join('\n'),
          approverIds: [grace.id, alan.id],
          channelIds: [opsChannelId],
          timeoutSec: 14400,
          onTimeout: 'reject',
        },
        {
          id: 'failover',
          kind: 'action',
          name: 'Switch the processor',
          action: 'http.request',
          connectionId: conn.paymentsAdmin,
          inputs: { method: 'POST', url: '/routing', body: { processor: '{{inputs.processor}}', percent: '{{inputs.percent}}', reason: '{{inputs.reason}}', requestedBy: '{{run.startedBy}}' } },
          retry: { attempts: 2, backoffSec: 5 },
        },
        {
          id: 'record',
          kind: 'action',
          name: 'Record the change',
          action: 'opsvorn.changes.record',
          inputs: { kind: 'config', title: 'Card payments: {{inputs.percent}}% routed to {{inputs.processor}}', text: '{{inputs.reason}}', service: 'payments', tags: { processor: '{{inputs.processor}}' } },
        },
        {
          id: 'on_incident',
          kind: 'if',
          name: 'Started from an incident?',
          condition: 'trigger.incident',
          then: [
            {
              id: 'incident_note',
              kind: 'action',
              name: 'Note it on the incident',
              action: 'opsvorn.incident.note',
              inputs: {
                incident: '{{trigger.incident.id}}',
                body: 'Card payments failed over: {{inputs.percent}}% to {{inputs.processor}}, approved by {{steps.approve.output.decidedBy}}.',
                url: '{{run.url}}',
                starred: true,
              },
            },
          ],
          else: [],
        },
        {
          id: 'tell',
          kind: 'action',
          name: 'Tell Payments',
          action: 'opsvorn.notify',
          inputs: {
            channelIds: [paymentsChannelId],
            title: 'Card payments failed over to {{inputs.processor | capitalize}} ({{inputs.percent}}%)',
            text: '{{inputs.reason}}\nApproved by {{steps.approve.output.decidedBy}}.',
            url: '{{run.url}}',
          },
        },
      ],
      settings: { maxConcurrentRuns: 1, notifyOnFailure: [opsChannelId] },
    } satisfies WorkflowDefinition,
  });

  const undo = await create({
    name: 'Roll back a failed release',
    description: 'Quality gates start it when a new version is worse than the last one: asks on call, then deploys the previous version again.',
    team: 'SRE',
    tags: ['deploys', 'quality-gates'],
    definition: {
      trigger: { type: 'manual', inputs: [] },
      steps: [
        {
          id: 'approve',
          kind: 'approval',
          name: 'Ask on call',
          title: 'Roll back {{trigger.gate.service}} {{trigger.gate.version}}?',
          message: '{{trigger.gate.rule}}: {{trigger.gate.summary}}\n{{trigger.gate.url}}',
          approverIds: [grace.id, alan.id],
          channelIds: [opsChannelId],
          timeoutSec: 3600,
          onTimeout: 'reject',
        },
        {
          id: 'rollback',
          kind: 'action',
          name: 'Deploy the previous version',
          action: 'github.dispatch',
          connectionId: conn.github,
          inputs: { repository: '{{trigger.gate.repo}}', workflow: 'rollback.yml', ref: 'main', inputs: { service: '{{trigger.gate.service}}', from: '{{trigger.gate.version}}' } },
        },
        {
          id: 'record',
          kind: 'action',
          name: 'Record the rollback',
          action: 'opsvorn.changes.record',
          inputs: { kind: 'deployment', title: 'Rolled back {{trigger.gate.service}} {{trigger.gate.version}}', text: '{{trigger.gate.summary}}', service: '{{trigger.gate.service}}', tags: { gate: '{{trigger.gate.id}}' } },
        },
        {
          id: 'tell',
          kind: 'action',
          name: 'Tell on call',
          action: 'opsvorn.notify',
          inputs: {
            channelIds: [opsChannelId],
            title: 'Rolling back {{trigger.gate.service}} {{trigger.gate.version}}',
            text: '{{trigger.gate.summary}}\nApproved by {{steps.approve.output.decidedBy}}.',
            url: '{{run.url}}',
          },
        },
      ],
      settings: { maxConcurrentRuns: 1, notifyOnFailure: [opsChannelId] },
    } satisfies WorkflowDefinition,
  });

  const rollback = await fromTemplate('flag-rollback', { team: 'Checkout' });
  const declare = await fromTemplate('auto-declare-tier1', { team: 'SRE' });

  // ---------------------------------------------------------------- who wrote what, and when
  const T = {
    failover: now - 30 * DAY - 2 * HOUR - 9 * MIN,
    enrich: now - 26 * DAY - 3 * HOUR - 12 * MIN,
    recheck: now - 25 * DAY - 1 * HOUR - 30 * MIN,
    storefront: now - 22 * DAY - 3 * HOUR - 33 * MIN,
    deploys: now - 21 * DAY - 4 * HOUR - 18 * MIN,
    restart: now - 20 * DAY - 5 * HOUR - 41 * MIN,
    followUp: now - 20 * DAY - 2 * HOUR - 55 * MIN,
    summary: now - 15 * DAY - 6 * HOUR - 4 * MIN,
    rollback: now - 12 * DAY - 5 * HOUR - 26 * MIN,
    declare: now - 6 * DAY - 1 * HOUR - 48 * MIN,
    undo: now - 24 * DAY - 2 * HOUR - 21 * MIN,
    restartV2: now - 4 * DAY - 2 * HOUR - 7 * MIN,
  };
  const authors: Array<[Saved['workflow'], number, Person]> = [
    [enrich, T.enrich, ada],
    [restart, T.restart, alan],
    [recheck, T.recheck, ada],
    [followUp, T.followUp, grace],
    [summary, T.summary, ada],
    [deploys, T.deploys, alan],
    [storefront, T.storefront, grace],
    [failover, T.failover, grace],
    [rollback, T.rollback, katherine],
    [declare, T.declare, ada],
    [undo, T.undo, alan],
  ];
  const infoOf = async (wf: Saved['workflow'], createdAt: number, later: Record<number, number> = {}): Promise<WfInfo> => {
    const saved = await db
      .select({ version: workflowVersions.version, definition: workflowVersions.definition })
      .from(workflowVersions)
      .where(eq(workflowVersions.workflowId, wf.id))
      .orderBy(workflowVersions.version);
    return { id: wf.id, name: wf.name, createdAt, versions: saved.map((v) => ({ version: v.version, def: v.definition as unknown as WorkflowDefinition, from: later[v.version] ?? createdAt })) };
  };
  const W = {
    enrich: await infoOf(enrich, T.enrich),
    restart: await infoOf(restart, T.restart, { 2: T.restartV2 }),
    recheck: await infoOf(recheck, T.recheck),
    followUp: await infoOf(followUp, T.followUp),
    summary: await infoOf(summary, T.summary),
    deploys: await infoOf(deploys, T.deploys),
    storefront: await infoOf(storefront, T.storefront),
    failover: await infoOf(failover, T.failover),
    rollback: await infoOf(rollback, T.rollback),
    undo: await infoOf(undo, T.undo),
  };

  // ---------------------------------------------------------------- the runs they would have made
  const recent = now - MIN;
  const specs: RunSpec[] = [];
  const autoTrigger = (def: WorkflowDefinition, payload: Json): Json => ({ ...payload, inputs: coerceInputs(def.trigger.inputs, {}).values });
  const manual = (wf: WfInfo, at: number, by: Person, inputs: Json, extra: Partial<RunSpec> = {}, context: Json = {}): RunSpec => {
    const def = versionAt(wf, at).def;
    return {
      wf,
      at,
      kind: 'manual',
      triggerKey: null,
      trigger: { ...context, event: 'manual', inputs: coerceInputs(def.trigger.inputs, inputs).values, user: { id: by.id, name: by.name, email: by.email } },
      startedBy: by,
      ...extra,
    };
  };
  const approveAs = (by: Person, comment: string, afterMs: number): Scenario['decide'] => (stepId) => (stepId === 'approve' ? { status: 'approved', by, comment, afterMs } : undefined);

  // Alerts: enrichment and restarts.
  const rawAlerts = new Map<number, Json | null>();
  const alertRaw = async (id: number): Promise<Json | null> => {
    if (!rawAlerts.has(id)) rawAlerts.set(id, ((await alertPayload(kit.ctx, id, 'created')) as Json | null) ?? null);
    return rawAlerts.get(id) ?? null;
  };
  const search5xx = [...w.alerts].reverse().find((a) => /search/i.test(a.summary) && /5xx/i.test(a.summary));
  const alertRuns = async (wf: WfInfo, limit: number, scenario: (alertId: number) => Scenario | undefined) => {
    let picked = 0;
    for (const a of [...w.alerts].reverse()) {
      if (a.createdAt <= wf.createdAt || a.createdAt > recent) continue;
      if (picked >= limit && a.id !== search5xx?.id) continue;
      const raw = await alertRaw(a.id);
      if (!raw) continue;
      const payload = alertAsOf(raw, 'created');
      const def = versionAt(wf, a.createdAt).def;
      if (!accepts(def, 'alert', 'created', payload)) continue;
      specs.push({ wf, at: a.createdAt, kind: 'alert', triggerKey: `alert:${a.id}:created`, trigger: autoTrigger(def, payload), alertId: a.id, scenario: scenario(a.id) });
      picked++;
    }
  };
  await alertRuns(W.enrich, 40, () => undefined);
  await alertRuns(W.restart, 40, (alertId) =>
    alertId === search5xx?.id
      ? {
          act: (stepId) => (stepId === 'after' ? queryResult(int(3, 6), 'service:search status:error', 2) : undefined),
          decide: approveAs(grace, 'Go ahead. The search pods have been flapping since the last deploy.', 130 * SEC),
        }
      : undefined,
  );

  // Monitors going down: re-check before telling #ops.
  const monitorTrigger = (m: MonitorInfo, status: string, previous: string, message: string): Json => ({
    event: status,
    monitor: { id: m.id, name: m.name, type: m.type, status, previous, message, tags: m.tags, url: `${kit.ctx.config.baseUrl}/monitors/${m.id}` },
    service: m.service,
  });
  const recheckSpecs: RunSpec[] = [];
  for (const d of history.monitorDowns.filter((x) => x.at > W.recheck.createdAt && x.at <= recent).slice(-30)) {
    const m = history.monitors.get(d.monitorId);
    if (!m) continue;
    const payload = monitorTrigger(m, 'down', d.previous, d.message || m.message);
    const def = versionAt(W.recheck, d.at).def;
    if (!accepts(def, 'monitor', 'down', payload)) continue;
    recheckSpecs.push({ wf: W.recheck, at: d.at, kind: 'monitor', triggerKey: `monitor:${m.id}:down:${d.at}`, trigger: autoTrigger(def, payload) });
  }
  const paymentsDown = [...recheckSpecs].reverse().find((s) => /payment/i.test(JSON.stringify((s.trigger.monitor as Json).name) + JSON.stringify(s.trigger.service ?? '')));
  if (paymentsDown) paymentsDown.scenario = { act: (stepId, _inputs, attempt) => (stepId === 'tell' && attempt === 1 ? slackDown() : undefined) };
  specs.push(...recheckSpecs);

  // Resolved incidents: follow-up issues.
  for (const row of history.incidentRows) {
    const resolvedAt = row.resolvedAt?.getTime() ?? 0;
    if (row.private || row.state !== 'resolved' || resolvedAt <= W.followUp.createdAt || resolvedAt > recent) continue;
    const payload = (await incidentPayload(kit.ctx, row, 'resolved')) as Json;
    const def = versionAt(W.followUp, resolvedAt).def;
    if (!accepts(def, 'incident', 'resolved', payload)) continue;
    specs.push({ wf: W.followUp, at: resolvedAt, kind: 'incident', triggerKey: `incident:${row.id}:resolved:${resolvedAt}`, trigger: autoTrigger(def, payload), incidentId: row.id });
  }

  // The weekday on-call summary.
  for (const slot of weekdayMornings(Math.max(W.summary.createdAt, now - 15 * DAY), recent)) {
    const at = slot + between(500, 2000);
    const def = versionAt(W.summary, at).def;
    specs.push({ wf: W.summary, at, kind: 'schedule', triggerKey: `schedule:${iso(slot)}`, trigger: autoTrigger(def, { event: 'schedule', scheduledAt: iso(slot), firedAt: iso(at), cron: def.trigger.cron ?? '0 9 * * 1-5', timezone: 'UTC' }) });
  }

  // Deploys reported by CI.
  const COMMITS: Record<string, string[]> = {
    'web-frontend': ['Lazy-load product images below the fold', 'Fix the size picker on small screens', 'Show delivery estimates on product pages'],
    checkout: ['Validate postcodes before payment', 'Remember the last used address', 'Retry payment authorization once on 502'],
    'order-worker': ['Batch inventory updates', 'Retry fulfilment webhooks with jitter', 'Upgrade the Postgres driver'],
    payments: ['Add idempotency keys to refunds', 'Log processor response codes', 'Rotate the Stripe restricted key'],
    search: ['Boost in-stock products', 'Cache facet counts for 60 seconds', 'Tune the synonym list for footwear'],
    recommendations: ['Refresh the model nightly instead of weekly', 'Cache the "customers also bought" panel for 10 minutes'],
    cart: ['Merge guest carts on sign-in', 'Fix rounding of percentage discounts', 'Move cart sessions to Redis 7'],
  };
  const releases: Record<string, number[]> = { 'web-frontend': [5, 12, 0], checkout: [2, 40, 1], 'order-worker': [4, 1, 3], payments: [3, 7, 1], search: [3, 6, 2], recommendations: [1, 39, 0], cart: [1, 18, 2] };
  const nextRelease = (service: string): string => {
    const v = releases[service] ?? [1, 0, 0];
    if (rand() < 0.4) v[2] = (v[2] ?? 0) + 1;
    else v.splice(1, 2, (v[1] ?? 0) + 1, 0);
    releases[service] = v;
    return v.join('.');
  };
  const workingHours = (t: number) => {
    const d = DateTime.fromMillis(t, { zone: 'UTC' });
    const day = d.weekday > 5 ? d.minus({ days: d.weekday - 5 }) : d;
    return day.set({ hour: int(8, 16), minute: int(0, 59), second: int(0, 59) }).toMillis();
  };
  type Delivery = { at: number; service: string; status: 'success' | 'failure'; message?: string; by?: Person; slack?: 'flaky' | 'down' };
  const deliveries: Delivery[] = [];
  if (search5xx && search5xx.createdAt - 11 * MIN > W.deploys.createdAt) deliveries.push({ at: search5xx.createdAt - 11 * MIN, service: 'search', status: 'success', message: 'Switch typo tolerance to the new analyzer', by: alan });
  deliveries.push({ at: workingHours(now - 6 * DAY), service: 'cart', status: 'failure', message: 'Move cart sessions to Redis 7', by: katherine, slack: 'flaky' });
  deliveries.push({ at: workingHours(now - 2 * DAY - 6 * HOUR), service: 'order-worker', status: 'failure', message: 'Retry fulfilment webhooks with jitter', by: grace, slack: 'down' });
  const quiet = ['web-frontend', 'order-worker', 'search', 'recommendations', 'cart', 'checkout', 'payments'];
  while (deliveries.length < 16) {
    const at = workingHours(between(W.deploys.createdAt + 2 * HOUR, now - 2 * DAY - 12 * HOUR));
    if (at <= W.deploys.createdAt || deliveries.some((d) => Math.abs(d.at - at) < 2 * HOUR)) continue;
    deliveries.push({ at, service: pickOne(quiet), status: 'success' });
  }
  deliveries.sort((a, b) => a.at - b.at);
  for (const d of deliveries) {
    const version = nextRelease(d.service);
    const by = d.by ?? pickOne([ada, grace, alan, katherine]);
    const body: Json = {
      service: d.service,
      version,
      env: 'production',
      status: d.status,
      commit: hex(40),
      commitMessage: d.message ?? pickOne(COMMITS[d.service] ?? ['Routine dependency updates']),
      author: by.name,
      url: `https://github.com/acme/${d.service}/actions/runs/${int(7_100_000_000, 7_900_000_000)}`,
    };
    const key = `deploy-${d.service}-${version}`;
    const def = versionAt(W.deploys, d.at).def;
    const headers = { host: new URL(kit.baseUrl).host, 'user-agent': 'curl/8.5.0', accept: '*/*', 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify(body))), 'idempotency-key': key };
    specs.push({
      wf: W.deploys,
      at: d.at,
      kind: 'webhook',
      triggerKey: `webhook:${key}`,
      trigger: autoTrigger(def, { event: 'webhook', body, headers, query: {}, receivedAt: iso(d.at) }),
      scenario:
        d.slack === 'flaky'
          ? { act: (stepId, _inputs, attempt) => (stepId === 'tell' && attempt === 1 ? slackDown() : undefined) }
          : d.slack === 'down'
            ? { act: (stepId) => (stepId === 'tell' ? slackDown() : undefined) }
            : undefined,
    });
  }

  // Storefront health checks, run by hand.
  const live = history.incidentRows.find((i) => i.state !== 'resolved' && /card payments/i.test(i.title));
  const slow = w.searchSlow.find((p) => p.from + 9 * MIN > W.storefront.createdAt && p.from + 9 * MIN < Math.min(p.to, recent));
  specs.push(manual(W.storefront, T.storefront + 26 * MIN, grace, {}));
  specs.push(manual(W.storefront, workingHours(now - 17 * DAY), alan, {}));
  if (slow) specs.push(manual(W.storefront, slow.from + 9 * MIN, ada, {}));
  specs.push(manual(W.storefront, workingHours(now - 6 * DAY - 2 * HOUR), katherine, { notify: false }));
  specs.push(manual(W.storefront, workingHours(now - DAY - 8 * HOUR), alan, {}));
  specs.push(manual(W.storefront, Math.min(kit.start - 12 * MIN, now - 4 * MIN), katherine, {}));

  // Card payment failovers: a drill, a rejected request and the live one.
  specs.push(
    manual(W.failover, workingHours(now - 9 * DAY), alan, { processor: 'braintree', percent: 5, reason: 'Quarterly failover drill: 5% of card payments to Braintree for 10 minutes.' }, {
      scenario: { decide: approveAs(grace, 'Drill approved. Switch back after 10 minutes and post the numbers in #payments.', 3 * MIN + 20 * SEC) },
    }),
  );
  specs.push(
    manual(W.failover, workingHours(now - 2 * DAY), katherine, { processor: 'adyen', percent: 100, reason: 'Stripe latency alerts on checkout.' }, {
      scenario: {
        decide: (stepId) =>
          stepId === 'approve' ? { status: 'rejected', by: alan, comment: 'Stripe recovered five minutes ago (status page is green). Not worth a failover.', afterMs: 4 * MIN + 10 * SEC } : undefined,
      },
    }),
  );
  if (live) {
    const liveContext = { incident: ((await incidentPayload(kit.ctx, live, 'manual')) as Json).incident };
    specs.push(
      manual(
        W.failover,
        Math.min(kit.start - 3 * MIN, now - 2 * MIN),
        katherine,
        { processor: 'adyen', percent: 100, reason: 'Stripe charges are timing out; move card traffic to Adyen until Stripe recovers.' },
        { incidentId: live.id, scenario: { decide: (stepId) => (stepId === 'approve' ? { status: 'pending' } : undefined) } },
        liveContext,
      ),
    );
  }

  // Feature flag rollbacks: one real rollback and one with nothing to roll back.
  const flagAt = now - 4 * DAY - 40 * MIN;
  const flag: ChangeEventInput = {
    timestamp: flagAt,
    kind: 'feature_flag',
    title: 'Enabled checkout.express-pay for 50% of web users',
    service: 'checkout',
    tags: { flag: 'checkout.express-pay', rollout: '50%' },
    source: 'flags',
    author: katherine.name,
    url: `${acme}/flag-service/flags/checkout.express-pay`,
    alertType: 'info',
    dedupKey: 'demo-workflows-express-pay',
  };
  await recordChangeEvents(kit.ctx, [flag]);
  w.changes.push({ ts: flagAt, kind: 'feature_flag', title: flag.title, service: 'checkout', env: null, version: null, author: katherine.name, url: flag.url ?? null, source: 'flags', tags: flag.tags ?? {} });
  specs.push(
    manual(W.rollback, now - 4 * DAY, grace, { service: 'checkout', reason: 'Express pay double-charges some Safari users (support tickets since the rollout).' }, {
      scenario: { decide: approveAs(alan, 'Approved, turn it off. I will tell the checkout team.', 2 * MIN + 5 * SEC) },
    }),
  );
  specs.push(manual(W.rollback, workingHours(now - 8 * DAY), katherine, { service: 'search', reason: 'Search relevance dropped after this morning.' }));

  // The quality gate failed checkout 2.15.0 (scripts/demo-quality.ts has the check) and asked whether to roll back.
  const release = demoReleases(kit.start).find((x) => x.service === 'checkout' && x.version === '2.15.0')!;
  const gateAt = release.at + CHECKOUT_GATE.after;
  specs.push({
    wf: W.undo,
    at: gateAt,
    kind: 'manual',
    triggerKey: `gate:${CHECKOUT_GATE.run}`,
    trigger: {
      event: 'manual',
      inputs: {},
      gate: {
        id: CHECKOUT_GATE.run,
        rule: CHECKOUT_GATE.rule,
        status: 'failed',
        summary: `Failed: ${CHECKOUT_GATE.rule}`,
        repo: 'acme/shop-backend',
        sha: release.pulls.at(-1)?.sha ?? null,
        service: 'checkout',
        env: 'prod',
        version: '2.15.0',
        url: `${kit.ctx.config.baseUrl}/quality/runs/${CHECKOUT_GATE.run}`,
      },
      service: { name: 'checkout' },
    },
    startedBy: null,
    scenario: {
      decide: (stepId) =>
        stepId === 'approve' ? { status: 'rejected', by: grace, comment: 'Only orders without an active coupon fail. We fix it forward in #1207.', afterMs: 6 * MIN + 40 * SEC } : undefined,
    },
  });

  // ---------------------------------------------------------------- run them, oldest first
  specs.sort((a, b) => a.at - b.at);
  const numbers = specs.length
    ? rows<{ n: string }>(await db.execute(sql`select nextval(pg_get_serial_sequence('workflow_runs', 'number')) as n from generate_series(1, ${specs.length})`))
        .map((r) => Number(r.n))
        .sort((a, b) => a - b)
    : [];
  const results: SimResult[] = [];
  for (const [i, spec] of specs.entries()) results.push(await simulate(w, spec, numbers[i]!));
  await inChunks(
    results.map((r) => r.run),
    200,
    (chunk) => db.insert(workflowRuns).values(chunk),
  );
  await inChunks(
    results.flatMap((r) => r.steps),
    200,
    (chunk) => db.insert(workflowSteps).values(chunk),
  );
  await inChunks(
    results.flatMap((r) => r.approvals),
    200,
    (chunk) => db.insert(workflowApprovals).values(chunk),
  );

  // ---------------------------------------------------------------- the trigger log of the last week
  const runsByKey = new Map<string, number>();
  for (const r of results) if (r.spec.triggerKey) runsByKey.set(r.spec.triggerKey, (runsByKey.get(r.spec.triggerKey) ?? 0) + 1);
  const eventRows: Array<typeof workflowEvents.$inferInsert> = [];
  const addEvent = (key: string, kind: 'alert' | 'monitor' | 'incident', event: string, payload: Json, at: number) => {
    const claimedAt = at + int(4, 40);
    eventRows.push({ key, kind, event, payload, workflowId: null, status: 'done', runs: runsByKey.get(key) ?? 0, attempts: 1, error: null, claimedAt: new Date(claimedAt), processedAt: new Date(claimedAt + int(20, 400)), createdAt: new Date(at) });
  };
  const weekAgo = now - 7 * DAY;
  const inWeek = (t: number | null | undefined): t is number => typeof t === 'number' && t >= weekAgo && t <= recent;
  const weekAlerts = await db
    .select({ id: alerts.id, createdAt: alerts.createdAt, acknowledgedAt: alerts.acknowledgedAt, resolvedAt: alerts.resolvedAt })
    .from(alerts)
    .where(gte(alerts.createdAt, new Date(weekAgo - 2 * DAY)));
  for (const a of weekAlerts) {
    const created = a.createdAt.getTime();
    const acked = a.acknowledgedAt?.getTime();
    const resolved = a.resolvedAt?.getTime();
    if (!inWeek(created) && !inWeek(acked) && !inWeek(resolved)) continue;
    const raw = await alertRaw(a.id);
    if (!raw) continue;
    if (inWeek(created)) addEvent(`alert:${a.id}:created`, 'alert', 'created', alertAsOf(raw, 'created'), created);
    if (inWeek(acked)) addEvent(`alert:${a.id}:acknowledged:${acked}`, 'alert', 'acknowledged', alertAsOf(raw, 'acknowledged'), acked);
    if (inWeek(resolved)) addEvent(`alert:${a.id}:resolved`, 'alert', 'resolved', alertAsOf(raw, 'resolved'), resolved);
  }
  const weekMonitorEvents = await db
    .select({ monitorId: monitorEvents.monitorId, fromStatus: monitorEvents.fromStatus, toStatus: monitorEvents.toStatus, message: monitorEvents.message, createdAt: monitorEvents.createdAt })
    .from(monitorEvents)
    .where(gte(monitorEvents.createdAt, new Date(weekAgo)))
    .orderBy(desc(monitorEvents.createdAt))
    .limit(2000);
  let monitorCount = 0;
  for (const e of weekMonitorEvents) {
    const status = e.toStatus;
    const previous = e.fromStatus ?? 'up';
    const at = e.createdAt.getTime();
    if (status === previous || !['down', 'degraded', 'up'].includes(status) || at > recent) continue;
    if (status === 'up' && previous !== 'down' && previous !== 'degraded') continue;
    const m = history.monitors.get(e.monitorId);
    if (!m) continue;
    const key = `monitor:${m.id}:${status}:${at}`;
    if (monitorCount >= 150 && !runsByKey.has(key)) continue;
    addEvent(key, 'monitor', status, monitorTrigger(m, status, previous, e.message ?? m.message), at);
    monitorCount++;
  }
  for (const row of history.incidentRows) {
    if (row.private || !row.state) continue;
    const declaredAt = row.createdAt.getTime();
    const resolvedAt = row.state === 'resolved' ? (row.resolvedAt?.getTime() ?? null) : null;
    if (inWeek(declaredAt)) {
      const payload = (await incidentPayload(kit.ctx, row, 'declared')) as Json;
      if (resolvedAt !== null) payload.incident = { ...(payload.incident as Json), state: 'active', status: 'investigating', resolvedAt: null };
      addEvent(`incident:${row.id}:declared`, 'incident', 'declared', payload, declaredAt);
    }
    if (resolvedAt !== null && resolvedAt <= recent && (inWeek(declaredAt) || resolvedAt > W.followUp.createdAt)) {
      addEvent(`incident:${row.id}:resolved:${resolvedAt}`, 'incident', 'resolved', (await incidentPayload(kit.ctx, row, 'resolved')) as Json, resolvedAt);
    }
  }
  eventRows.sort((a, b) => a.createdAt!.getTime() - b.createdAt!.getTime());
  await db.delete(workflowEvents);
  await inChunks(eventRows, 200, (chunk) => db.insert(workflowEvents).values(chunk).onConflictDoNothing());

  // ---------------------------------------------------------------- backdate authorship
  for (const [wf, createdAt, by] of authors) {
    const updatedAt = wf.id === restart.id ? T.restartV2 : createdAt + int(3, 50) * MIN;
    await db.update(workflows).set({ createdBy: by.id, updatedBy: by.id, createdAt: new Date(createdAt), updatedAt: new Date(updatedAt) }).where(eq(workflows.id, wf.id));
    await db
      .update(workflowVersions)
      .set({ createdBy: by.id, createdAt: new Date(createdAt) })
      .where(and(eq(workflowVersions.workflowId, wf.id), eq(workflowVersions.version, 1)));
  }
  await db
    .update(workflowVersions)
    .set({ createdBy: alan.id, createdAt: new Date(T.restartV2) })
    .where(and(eq(workflowVersions.workflowId, restart.id), eq(workflowVersions.version, 2)));
  for (const [id, c] of w.connections) {
    if (c.lastUsedAt) await db.update(workflowConnections).set({ lastUsedAt: new Date(c.lastUsedAt) }).where(eq(workflowConnections.id, id));
  }

  const waiting = results.reduce((n, r) => n + r.approvals.filter((a) => a.status === 'pending').length, 0);
  return {
    lines: [
      `Workflows:    ${authors.length} automations and runbooks, ${plural(connectionSpecs.length, 'connection')}, ${plural(results.length, 'past run')}; ${plural(waiting, 'approval')} waiting (${kit.baseUrl}/workflows/approvals)`,
    ],
    start: () => {
      void (async () => {
        try {
          const body = JSON.stringify({
            service: 'recommendations',
            version: nextRelease('recommendations'),
            env: 'production',
            status: 'success',
            commit: hex(40),
            commitMessage: 'Cache the "customers also bought" panel for 10 minutes',
            author: alan.name,
            url: `https://github.com/acme/recommendations/actions/runs/${int(7_900_000_000, 7_990_000_000)}`,
          });
          const res = await fetch(hook.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-opsvorn-signature': signBody(hook.secret, body), 'idempotency-key': `deploy-recommendations-${hex(6)}` },
            body,
          });
          if (!res.ok) kit.log(`Workflows demo: the CI webhook answered HTTP ${res.status}`);
          await kit.api('POST', `/workflows/${storefront.id}/run`, { inputs: {} });
        } catch (err) {
          kit.log(`Workflows demo: ${errorMessage(err)}`);
        }
      })();
    },
    stop: () => {
      platform.server.closeAllConnections();
      platform.server.close();
    },
  };
}
