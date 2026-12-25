// The posture scan: collect an account's resources, store the inventory with configuration history,
// evaluate the rule catalog, move findings through their lifecycle, page and notify, and update scores.
//
// Collection never writes to the cloud. A scan that fails to collect records the error and leaves the
// inventory alone; a partial collection only treats unseen resources as deleted for resource types
// that were fully enumerated, and rules reading data that could not be collected are skipped so their
// previous result is kept.
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import {
  cloudAccounts,
  postureAccounts,
  postureFindingEvents,
  postureFindings,
  postureIacScans,
  postureResources,
  postureScans,
  postureSnapshots,
  postureTrend,
} from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { conflict, errorMessage, notFound } from '../../lib/util';
import { SEVERITY_RANK, type PostureProvider, type PostureScan, type PostureSeverity } from '../../shared/posture';
import { openCloudAccount } from '../../telemetry/cloud/accounts';
import type { OpenCloudAccount } from '../../telemetry/cloud/registry';
import { alertNewFindings, alertTargets, recordPostureChanges, resolveFindingAlerts, type AlertTarget, type ResourceChange } from './alerting';
import { openPostureCloudApi, postureKubernetesSource, type PostureCloudApi, type PostureKubernetesSource } from './cloudapi';
import { collectAws } from './collectors/aws';
import { collectAzure } from './collectors/azure';
import { strArr, touchesUnknown, type CollectError, type CollectResult } from './collectors/common';
import { collectGcp } from './collectors/gcp';
import { normalizeKubernetes } from './collectors/kubernetes';
import { loadEvalRows, postureScore, recordTrend, type EvalRow } from './compliance';
import { conditionPaths } from './conditions';
import { assessResource, findingRisk, type ResourceRisk } from './enrich';
import { fixtureCloudApi } from './fixtures';
import { evaluateRule, loadCatalog, type Catalog } from './rules';
import { loadSettingsRow } from './settings';
import type { CollectedResource, RuleDef } from './types';
import { chunks, diffConfig, sha256, stableStringify, utcDay } from './util';

export type AccountRow = typeof postureAccounts.$inferSelect;
type FindingInsert = typeof postureFindings.$inferInsert;
type EventInsert = typeof postureFindingEvents.$inferInsert;

const DAY = 86_400_000;

// ------------------------------------------------------------------------------------ collection

interface CollectTargets {
  regions?: string[];
  projects?: string[];
  subscriptionId?: string;
  kubernetes?: { source: PostureKubernetesSource; cluster: string };
}

async function collectFrom(ctx: Ctx, account: AccountRow, api: PostureCloudApi, targets: CollectTargets, now: number, signal?: AbortSignal): Promise<CollectResult> {
  if (targets.kubernetes) {
    const { source, cluster } = targets.kubernetes;
    const objects = await source.objects(ctx, cluster, signal);
    return { resources: normalizeKubernetes(objects, { cluster }), errors: [], incompleteTypes: [], externalId: cluster };
  }
  switch (account.provider) {
    case 'aws':
      if (!api.aws) throw new Error('No AWS API transport is available for this account');
      return collectAws(api.aws, { regions: targets.regions?.length ? targets.regions : ['us-east-1'], accountName: account.name, externalId: account.externalId, now, signal });
    case 'gcp':
      if (!api.gcp) throw new Error('No Google Cloud API transport is available for this account');
      if (!targets.projects?.length) throw new Error('Set the project id of this Google Cloud account to scan it');
      return collectGcp(api.gcp, { projects: targets.projects, now, signal });
    case 'azure':
      if (!api.azure) throw new Error('No Azure API transport is available for this account');
      if (!targets.subscriptionId) throw new Error('Set the subscription id of this Azure account to scan it');
      return collectAzure(api.azure, { subscriptionId: targets.subscriptionId, signal });
    default:
      throw new Error(`Posture scanning does not support ${account.provider} accounts`);
  }
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

function gcpProject(account: OpenCloudAccount): string | null {
  const fromConfig = text(account.config?.projectId);
  if (fromConfig) return fromConfig;
  if (account.externalId) return account.externalId;
  const key = account.secrets.serviceAccountKey;
  if (key) {
    try {
      return text((JSON.parse(key) as Record<string, unknown>).project_id);
    } catch {
      return null;
    }
  }
  return null;
}

/** Kubernetes cluster name of a posture account (`k8s:<cluster>`). */
export const clusterOf = (account: Pick<AccountRow, 'key' | 'name'>): string => (account.key.startsWith('k8s:') ? account.key.slice(4) : account.name);

/** Reads an account's current resources through its fixture, the Kubernetes source or the cloud API. */
export async function collectAccount(ctx: Ctx, account: AccountRow, now: number, signal?: AbortSignal): Promise<CollectResult> {
  if (account.fixture) {
    // A fixture is a snapshot of a cloud taken when the account was added: its timestamps stay put
    // between scans (no phantom configuration changes) and ages grow as in a real account.
    const fx = fixtureCloudApi(account.fixture, account.createdAt.getTime());
    if (!fx) throw new Error(`Unknown posture fixture "${account.fixture}"`);
    return collectFrom(ctx, account, fx.api, fx, now, signal);
  }
  if (account.kind === 'kubernetes') {
    const source = postureKubernetesSource();
    if (!source) throw new Error('Kubernetes inventory is not available to posture scanning in this build');
    return collectFrom(ctx, account, {}, { kubernetes: { source, cluster: clusterOf(account) } }, now, signal);
  }
  if (!account.cloudAccountId) throw new Error('This posture account is not linked to a cloud account');
  const [row] = await ctx.db.select().from(cloudAccounts).where(eq(cloudAccounts.id, account.cloudAccountId));
  if (!row) throw new Error('The cloud account behind this posture account was deleted');
  const open = openCloudAccount(ctx, row);
  const api = await openPostureCloudApi(ctx, open);
  if (!api) throw new Error('Cloud API access for posture scanning is not configured in this build');
  const config = open.config ?? {};
  return collectFrom(
    ctx,
    account,
    api,
    {
      regions: strArr(config.regions).filter(Boolean),
      projects: [gcpProject(open)].filter((p): p is string => !!p),
      subscriptionId: text(config.subscriptionId) ?? open.externalId ?? undefined,
    },
    now,
    signal,
  );
}

// ------------------------------------------------------------------------------------ helpers

const resourceHash = (r: CollectedResource): string =>
  sha256(stableStringify({ type: r.type, name: r.name, region: r.region, tags: r.tags, config: r.config, relationships: r.relationships }));

/** The document configuration diffs are computed on. */
const diffDoc = (r: { config: Record<string, unknown>; tags: Record<string, string>; relationships: Array<{ type: string; target: string }> }) => ({
  ...r.config,
  tags: r.tags,
  relationships: r.relationships.map((x) => `${x.type} → ${x.target}`),
});

/** Keeps the previous values of config paths that could not be collected this time. */
function carryUnknown(config: Record<string, unknown>, previous: Record<string, unknown>, unknown: string[]): Record<string, unknown> {
  const out = structuredClone(config);
  for (const path of unknown) {
    if (/[[\]*]/.test(path)) continue;
    const parts = path.split('.');
    let src: unknown = previous;
    for (const p of parts) src = src && typeof src === 'object' ? (src as Record<string, unknown>)[p] : undefined;
    if (src === undefined) continue;
    let dst = out;
    for (const p of parts.slice(0, -1)) {
      if (!dst[p] || typeof dst[p] !== 'object' || Array.isArray(dst[p])) dst[p] = {};
      dst = dst[p] as Record<string, unknown>;
    }
    dst[parts.at(-1)!] = structuredClone(src);
  }
  return out;
}

export function rulePaths(rule: RuleDef): string[] {
  return [...(rule.scope ? conditionPaths(rule.scope) : []), ...(rule.condition ? conditionPaths(rule.condition) : [])];
}

const MAX_EVIDENCE = 25;
const trimEvidence = (e: FindingInsert['evidence']) => (e ?? []).slice(0, MAX_EVIDENCE);

const evidenceKey = (e: FindingInsert['evidence']) => stableStringify(e ?? []);

// ------------------------------------------------------------------------------------ the scan

export interface RunScanOptions {
  /** schedule | manual | demo | rules */
  trigger: string;
  /** Scan time (defaults to now). */
  now?: number;
  signal?: AbortSignal;
  /** Replaces collection (re-evaluation from the stored inventory, tests, the demo). */
  collect?: (account: AccountRow, now: number) => Promise<CollectResult>;
  /** Page and notify for new findings (default true). */
  alerts?: boolean;
}

const running = new Set<string>();

export const scanRunning = (accountId: string): boolean => running.has(accountId);

/** Scans one account. Rejects with 409 while a scan of the same account is running. */
export async function runScan(ctx: Ctx, accountId: string, opts: RunScanOptions): Promise<PostureScan> {
  if (running.has(accountId)) throw conflict('A scan of this account is already running');
  running.add(accountId);
  try {
    return await ctx.mutex.run(`posture-scan:${accountId}`, () => scanAccount(ctx, accountId, opts));
  } finally {
    running.delete(accountId);
  }
}

export function toScan(row: typeof postureScans.$inferSelect, accountName: string): PostureScan {
  return {
    id: row.id,
    accountId: row.accountId,
    accountName,
    trigger: row.trigger,
    status: (['running', 'ok', 'partial', 'error'].includes(row.status) ? row.status : 'error') as PostureScan['status'],
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    durationMs: row.durationMs,
    resources: row.resources,
    evaluations: row.evaluations,
    failed: row.failed,
    newFindings: row.newFindings,
    resolvedFindings: row.resolvedFindings,
    changes: row.changes,
    errors: row.errors ?? [],
  };
}

async function scanAccount(ctx: Ctx, accountId: string, opts: RunScanOptions): Promise<PostureScan> {
  const [account] = await ctx.db.select().from(postureAccounts).where(eq(postureAccounts.id, accountId));
  if (!account) throw notFound('Posture account');
  const now = opts.now ?? Date.now();
  const clock = Date.now();
  const [scan] = await ctx.db.insert(postureScans).values({ accountId, trigger: opts.trigger, status: 'running', startedAt: new Date(now) }).returning();
  await ctx.db.update(postureAccounts).set({ status: 'scanning', updatedAt: new Date() }).where(eq(postureAccounts.id, accountId));

  const fail = async (err: unknown): Promise<PostureScan> => {
    const message = errorMessage(err).slice(0, 1000);
    const durationMs = Date.now() - clock;
    const settings = await loadSettingsRow(ctx);
    const [row] = await ctx.db
      .update(postureScans)
      .set({ status: 'error', finishedAt: new Date(now + durationMs), durationMs, errors: [{ scope: 'scan', message }] })
      .where(eq(postureScans.id, scan!.id))
      .returning();
    await ctx.db
      .update(postureAccounts)
      .set({
        status: 'error',
        lastError: message,
        lastScanAt: new Date(now),
        lastDurationMs: durationMs,
        nextScanAt: new Date(now + settings.scanIntervalMinutes * 60_000),
        updatedAt: new Date(),
      })
      .where(eq(postureAccounts.id, accountId));
    ctx.log.warn(`cspm: scan of ${account.name} failed: ${message}`);
    return toScan(row!, account.name);
  };

  let result: CollectResult;
  try {
    result = opts.collect ? await opts.collect(account, now) : await collectAccount(ctx, account, now, opts.signal);
  } catch (err) {
    return fail(err);
  }
  try {
    const stats = await applyCollection(ctx, account, scan!.id, result, now, opts);
    const durationMs = Date.now() - clock;
    const errors = [...result.errors, ...stats.errors].slice(0, 100);
    const status = errors.length ? 'partial' : 'ok';
    const [row] = await ctx.db
      .update(postureScans)
      .set({
        status,
        finishedAt: new Date(now + durationMs),
        durationMs,
        resources: stats.resources,
        evaluations: stats.evaluations,
        failed: stats.failed,
        newFindings: stats.opened,
        resolvedFindings: stats.resolved,
        changes: stats.changes,
        errors,
      })
      .where(eq(postureScans.id, scan!.id))
      .returning();
    await ctx.db
      .update(postureAccounts)
      .set({
        status,
        lastError: errors.length ? errors.slice(0, 3).map((e) => `${e.scope}: ${e.message}`).join('; ').slice(0, 1000) : null,
        lastScanAt: new Date(now),
        lastDurationMs: durationMs,
        nextScanAt: new Date(now + stats.intervalMinutes * 60_000),
        ...(result.externalId && !account.externalId ? { externalId: result.externalId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(postureAccounts.id, accountId));
    return toScan(row!, account.name);
  } catch (err) {
    return fail(err);
  }
}

interface ApplyStats {
  resources: number;
  evaluations: number;
  failed: number;
  opened: number;
  resolved: number;
  changes: number;
  errors: CollectError[];
  intervalMinutes: number;
}

interface Prepared {
  r: CollectedResource;
  risk: ResourceRisk;
  hash: string;
  kind: 'created' | 'changed' | 'same';
  prevId: string | null;
}

async function applyCollection(ctx: Ctx, account: AccountRow, scanId: string, result: CollectResult, now: number, opts: RunScanOptions): Promise<ApplyStats> {
  const at = new Date(now);
  const [settings, catalog] = await Promise.all([loadSettingsRow(ctx), loadCatalog(ctx)]);
  const errors: CollectError[] = [];

  // ---- inventory
  const collected = new Map<string, CollectedResource>();
  for (const r of result.resources) collected.set(r.resourceId, r);
  const existing = await ctx.db
    .select({
      id: postureResources.id,
      resourceId: postureResources.resourceId,
      type: postureResources.type,
      hash: postureResources.hash,
      changedAt: postureResources.changedAt,
      firstSeenAt: postureResources.firstSeenAt,
      deletedAt: postureResources.deletedAt,
    })
    .from(postureResources)
    .where(eq(postureResources.accountId, account.id));
  const existingByRid = new Map(existing.map((e) => [e.resourceId, e]));
  const firstScan = !existing.length;

  // Previous configurations of resources that changed or have uncollectable paths.
  const needPrevious = [...collected.values()]
    .filter((r) => {
      const prev = existingByRid.get(r.resourceId);
      return prev && !prev.deletedAt && (r.unknown?.length || prev.hash !== resourceHash(r));
    })
    .map((r) => existingByRid.get(r.resourceId)!.id);
  const previous = new Map<string, { config: Record<string, unknown>; tags: Record<string, string>; relationships: Array<{ type: string; target: string }> }>();
  for (const ids of chunks(needPrevious, 300)) {
    const list = await ctx.db
      .select({ id: postureResources.id, config: postureResources.config, tags: postureResources.tags, relationships: postureResources.relationships })
      .from(postureResources)
      .where(inArray(postureResources.id, ids));
    for (const p of list) previous.set(p.id, p);
  }

  const prepared: Prepared[] = [];
  for (const raw of collected.values()) {
    const prev = existingByRid.get(raw.resourceId);
    const old = prev ? previous.get(prev.id) : undefined;
    const r = raw.unknown?.length && old ? { ...raw, config: carryUnknown(raw.config, old.config, raw.unknown) } : raw;
    const hash = resourceHash(r);
    const kind: Prepared['kind'] = !prev || prev.deletedAt ? 'created' : prev.hash !== hash ? 'changed' : 'same';
    prepared.push({ r, risk: assessResource(r), hash, kind, prevId: prev?.id ?? null });
  }

  const idByRid = new Map<string, string>();
  for (const group of chunks(prepared, 200)) {
    const rows = await ctx.db
      .insert(postureResources)
      .values(
        group.map((p) => {
          const prev = existingByRid.get(p.r.resourceId);
          return {
            accountId: account.id,
            provider: account.provider,
            type: p.r.type,
            resourceId: p.r.resourceId,
            name: p.r.name.slice(0, 500),
            region: p.r.region,
            tags: p.r.tags,
            config: p.r.config,
            relationships: p.r.relationships,
            hash: p.hash,
            owner: p.risk.owner,
            service: p.risk.service,
            internetExposed: p.risk.internetExposed,
            riskScore: p.risk.riskScore,
            firstSeenAt: prev?.firstSeenAt ?? at,
            lastSeenAt: at,
            changedAt: p.kind === 'same' ? (prev?.changedAt ?? null) : prev ? at : null,
            deletedAt: null,
          };
        }),
      )
      .onConflictDoUpdate({
        target: [postureResources.accountId, postureResources.resourceId],
        set: {
          provider: sql`excluded.provider`,
          type: sql`excluded.type`,
          name: sql`excluded.name`,
          region: sql`excluded.region`,
          tags: sql`excluded.tags`,
          config: sql`excluded.config`,
          relationships: sql`excluded.relationships`,
          hash: sql`excluded.hash`,
          owner: sql`excluded.owner`,
          service: sql`excluded.service`,
          internetExposed: sql`excluded.internet_exposed`,
          riskScore: sql`excluded.risk_score`,
          lastSeenAt: sql`excluded.last_seen_at`,
          changedAt: sql`excluded.changed_at`,
          deletedAt: sql`excluded.deleted_at`,
        },
      })
      .returning({ id: postureResources.id, resourceId: postureResources.resourceId });
    for (const row of rows) idByRid.set(row.resourceId, row.id);
  }

  const snapshots: Array<typeof postureSnapshots.$inferInsert> = [];
  const diffs = new Map<string, ReturnType<typeof diffConfig>>();
  for (const p of prepared) {
    const id = idByRid.get(p.r.resourceId)!;
    if (p.kind === 'created') snapshots.push({ resourceId: id, scanId, kind: 'created', config: p.r.config, diff: [], at });
    else if (p.kind === 'changed') {
      const old = previous.get(p.prevId!);
      const diff = old ? diffConfig(diffDoc(old), diffDoc(p.r)) : [];
      diffs.set(id, diff);
      snapshots.push({ resourceId: id, scanId, kind: 'changed', config: p.r.config, diff, at });
    }
  }

  // ---- deletions (only for fully enumerated types, and never when collection returned nothing but errors)
  const incomplete = new Set(result.incompleteTypes);
  const collectionFailed = result.resources.length === 0 && result.errors.length > 0;
  const gone = collectionFailed ? [] : existing.filter((e) => !e.deletedAt && !collected.has(e.resourceId) && !incomplete.has(e.type));
  const goneIds = gone.map((g) => g.id);
  for (const ids of chunks(goneIds, 500)) {
    await ctx.db.update(postureResources).set({ deletedAt: at }).where(inArray(postureResources.id, ids));
  }
  for (const g of gone) snapshots.push({ resourceId: g.id, scanId, kind: 'deleted', config: {}, diff: [], at });
  for (const group of chunks(snapshots, 200)) await ctx.db.insert(postureSnapshots).values(group);

  // ---- rule evaluation
  const existingFindings = await ctx.db
    .select({
      id: postureFindings.id,
      ruleId: postureFindings.ruleId,
      resourceId: postureFindings.resourceId,
      status: postureFindings.status,
      severity: postureFindings.severity,
      evidence: postureFindings.evidence,
      firstSeenAt: postureFindings.firstSeenAt,
      failingSince: postureFindings.failingSince,
      resolvedAt: postureFindings.resolvedAt,
      resolution: postureFindings.resolution,
      alertedAt: postureFindings.alertedAt,
      alertKind: postureFindings.alertKind,
      alertServiceId: postureFindings.alertServiceId,
    })
    .from(postureFindings)
    .where(eq(postureFindings.accountId, account.id));
  const fKey = (ruleId: string, resourceUuid: string) => `${ruleId}\u0000${resourceUuid}`;
  const prevFindings = new Map(existingFindings.map((f) => [fKey(f.ruleId, f.resourceId), f]));

  const upserts: FindingInsert[] = [];
  const pendingEvents: Array<{ key: string; kind: string; message: string }> = [];
  const resolvedForAlerts: AlertTarget[] = [];
  const notApplicableFail: string[] = [];
  const notApplicablePass: string[] = [];
  const ruleErrors = new Map<string, string>();
  const changeInfo = new Map<string, { opened: string[]; resolved: string[] }>();
  let evaluations = 0;
  let failed = 0;
  let opened = 0;
  let resolved = 0;
  const env = { now };

  for (const p of prepared) {
    const resourceUuid = idByRid.get(p.r.resourceId)!;
    const input = { type: p.r.type, name: p.r.name, region: p.r.region, tags: p.r.tags, config: p.r.config };
    const unknown = p.r.unknown;
    const track = p.kind === 'changed' ? { opened: [] as string[], resolved: [] as string[] } : null;
    if (track) changeInfo.set(resourceUuid, track);
    for (const rule of catalog.byType.get(p.r.type) ?? []) {
      const key = fKey(rule.id, resourceUuid);
      const prev = prevFindings.get(key);
      if (unknown?.length && touchesUnknown(rulePaths(rule), unknown)) continue;
      let crashed = false;
      const res = evaluateRule(rule, input, env, (err) => {
        crashed = true;
        if (!ruleErrors.has(rule.id)) ruleErrors.set(rule.id, errorMessage(err).slice(0, 300));
      });
      if (crashed) continue;
      if (res && unknown?.length && touchesUnknown(res.evidence.map((e) => e.path), unknown)) continue;
      if (!res) {
        if (prev?.status === 'fail' && !prev.resolvedAt) notApplicableFail.push(prev.id);
        else if (prev?.status === 'pass') notApplicablePass.push(prev.id);
        continue;
      }
      evaluations++;
      const wasOpen = !!prev && prev.status === 'fail' && !prev.resolvedAt;
      const base = {
        ruleId: rule.id,
        resourceId: resourceUuid,
        accountId: account.id,
        provider: account.provider,
        resourceType: p.r.type,
        region: p.r.region,
        ruleSeverity: rule.severity,
        riskFactors: p.risk.factors,
        evidence: trimEvidence(res.evidence),
        owner: p.risk.owner,
        service: p.risk.service,
        firstSeenAt: prev?.firstSeenAt ?? at,
        lastSeenAt: at,
      } satisfies Partial<FindingInsert>;
      if (res.pass) {
        upserts.push({
          ...base,
          status: 'pass',
          severity: rule.severity,
          riskScore: 0,
          message: null,
          failingSince: prev?.failingSince ?? null,
          resolvedAt: wasOpen ? at : (prev?.resolvedAt ?? null),
          resolution: wasOpen ? 'passed' : (prev?.resolution ?? null),
          alertedAt: prev?.alertedAt ?? null,
          alertKind: prev?.alertKind ?? null,
          alertServiceId: prev?.alertServiceId ?? null,
        });
        if (wasOpen) {
          resolved++;
          pendingEvents.push({ key, kind: 'resolved', message: 'Resolved: the resource now passes this rule' });
          resolvedForAlerts.push({ findingId: prev.id, ruleId: rule.id, providerResourceId: p.r.resourceId, alertKind: prev.alertKind, alertServiceId: prev.alertServiceId });
          track?.resolved.push(rule.title);
        }
        continue;
      }
      failed++;
      const risk = findingRisk(rule.severity, p.risk.factors);
      const message = (res.message ?? rule.title).slice(0, 1000);
      if (wasOpen) {
        const before = prev.severity as PostureSeverity;
        const escalated = (SEVERITY_RANK[risk.severity] ?? 0) > (SEVERITY_RANK[before] ?? 0);
        const realert = escalated && prev.alertKind !== 'page';
        upserts.push({
          ...base,
          status: 'fail',
          severity: risk.severity,
          riskScore: risk.riskScore,
          message,
          failingSince: prev.failingSince ?? at,
          resolvedAt: null,
          resolution: null,
          alertedAt: realert ? null : prev.alertedAt,
          alertKind: realert ? null : prev.alertKind,
          alertServiceId: realert ? null : prev.alertServiceId,
        });
        if (risk.severity !== before)
          pendingEvents.push({ key, kind: 'severity', message: `Severity ${escalated ? 'raised' : 'lowered'} from ${before} to ${risk.severity}` });
        else if (evidenceKey(prev.evidence) !== evidenceKey(base.evidence) && p.kind === 'changed')
          pendingEvents.push({ key, kind: 'evidence', message: 'Still failing after a configuration change' });
        continue;
      }
      opened++;
      upserts.push({
        ...base,
        status: 'fail',
        severity: risk.severity,
        riskScore: risk.riskScore,
        message,
        failingSince: at,
        resolvedAt: null,
        resolution: null,
        alertedAt: null,
        alertKind: null,
        alertServiceId: null,
      });
      pendingEvents.push(
        prev?.resolvedAt
          ? { key, kind: 'reopened', message: `Reopened: ${message}` }
          : { key, kind: 'opened', message: prev ? `Failing: ${message}` : `Opened: ${message}` },
      );
      track?.opened.push(rule.title);
    }
  }

  const findingIdByKey = new Map<string, string>();
  for (const group of chunks(upserts, 300)) {
    const rows = await ctx.db
      .insert(postureFindings)
      .values(group)
      .onConflictDoUpdate({
        target: [postureFindings.ruleId, postureFindings.resourceId],
        set: {
          accountId: sql`excluded.account_id`,
          provider: sql`excluded.provider`,
          resourceType: sql`excluded.resource_type`,
          region: sql`excluded.region`,
          status: sql`excluded.status`,
          severity: sql`excluded.severity`,
          ruleSeverity: sql`excluded.rule_severity`,
          riskScore: sql`excluded.risk_score`,
          riskFactors: sql`excluded.risk_factors`,
          evidence: sql`excluded.evidence`,
          message: sql`excluded.message`,
          owner: sql`excluded.owner`,
          service: sql`excluded.service`,
          lastSeenAt: sql`excluded.last_seen_at`,
          failingSince: sql`excluded.failing_since`,
          resolvedAt: sql`excluded.resolved_at`,
          resolution: sql`excluded.resolution`,
          alertedAt: sql`excluded.alerted_at`,
          alertKind: sql`excluded.alert_kind`,
          alertServiceId: sql`excluded.alert_service_id`,
        },
      })
      .returning({ id: postureFindings.id, ruleId: postureFindings.ruleId, resourceId: postureFindings.resourceId });
    for (const row of rows) findingIdByKey.set(fKey(row.ruleId, row.resourceId), row.id);
  }

  const events: EventInsert[] = [];
  for (const e of pendingEvents) {
    const findingId = findingIdByKey.get(e.key) ?? prevFindings.get(e.key)?.id;
    if (findingId) events.push({ findingId, kind: e.kind, message: e.message, at });
  }

  // Rules that no longer apply (out of scope, resource type changed): failures resolve, passes are dropped.
  for (const ids of chunks(notApplicableFail, 500)) {
    const rows = await ctx.db
      .update(postureFindings)
      .set({ resolvedAt: at, resolution: 'not-applicable', lastSeenAt: at })
      .where(inArray(postureFindings.id, ids))
      .returning({ id: postureFindings.id });
    resolved += rows.length;
    for (const r of rows) events.push({ findingId: r.id, kind: 'resolved', message: 'Resolved: the rule no longer applies to this resource', at });
  }
  resolvedForAlerts.push(...(await alertTargets(ctx, notApplicableFail)));
  for (const ids of chunks(notApplicablePass, 500)) await ctx.db.delete(postureFindings).where(inArray(postureFindings.id, ids));

  // Findings of deleted resources resolve.
  for (const ids of chunks(goneIds, 500)) {
    const rows = await ctx.db
      .update(postureFindings)
      .set({ resolvedAt: at, resolution: 'resource-deleted' })
      .where(and(inArray(postureFindings.resourceId, ids), eq(postureFindings.status, 'fail'), isNull(postureFindings.resolvedAt)))
      .returning({ id: postureFindings.id });
    resolved += rows.length;
    for (const r of rows) events.push({ findingId: r.id, kind: 'resolved', message: 'Resolved: the resource was deleted', at });
    resolvedForAlerts.push(...(await alertTargets(ctx, rows.map((r) => r.id))));
  }
  for (const group of chunks(events, 300)) await ctx.db.insert(postureFindingEvents).values(group);
  for (const [ruleId, message] of ruleErrors) errors.push({ scope: `rule:${ruleId}`, message });

  // ---- alerts, change events, scores
  await resolveFindingAlerts(ctx, resolvedForAlerts);
  if (opts.alerts !== false && account.enabled) {
    const outcome = await alertNewFindings(ctx, catalog, account.id, settings);
    for (const e of outcome.errors.slice(0, 10)) errors.push({ scope: 'alerts', message: e });
  }
  if (settings.configChangeEvents && !firstScan) {
    const changes: ResourceChange[] = [];
    for (const p of prepared) {
      if (p.kind !== 'changed') continue;
      const id = idByRid.get(p.r.resourceId)!;
      const info = changeInfo.get(id);
      if (!info) continue;
      changes.push({
        name: p.r.name,
        type: p.r.type,
        provider: account.provider as PostureProvider,
        accountName: account.name,
        region: p.r.region,
        service: p.risk.service,
        owner: p.risk.owner,
        resourceUuid: id,
        diff: diffs.get(id) ?? [],
        opened: info.opened,
        resolved: info.resolved,
      });
    }
    await recordPostureChanges(ctx, changes, now);
  }

  const evalRows = await loadEvalRows(ctx);
  await refreshAccountStats(ctx, catalog, evalRows, [account.id]);
  await recordTrend(ctx, catalog, now, evalRows);

  const createdCount = prepared.filter((p) => p.kind === 'created').length;
  return {
    resources: collected.size,
    evaluations,
    failed,
    opened,
    resolved,
    changes: prepared.filter((p) => p.kind === 'changed').length + gone.length + (firstScan ? 0 : createdCount),
    errors,
    intervalMinutes: settings.scanIntervalMinutes,
  };
}

/** Recomputes the cached resource count, open findings and score of accounts (all when omitted). */
export async function refreshAccountStats(ctx: Ctx, catalog: Catalog, evalRows?: EvalRow[], accountIds?: string[]): Promise<void> {
  const rowsAll = evalRows ?? (await loadEvalRows(ctx));
  const ids = accountIds ?? (await ctx.db.select({ id: postureAccounts.id }).from(postureAccounts)).map((a) => a.id);
  if (!ids.length) return;
  const counts = await ctx.db
    .select({ accountId: postureResources.accountId, n: sql<number>`count(*)::int` })
    .from(postureResources)
    .where(and(inArray(postureResources.accountId, ids), isNull(postureResources.deletedAt)))
    .groupBy(postureResources.accountId);
  const resourceCount = new Map(counts.map((c) => [c.accountId, Number(c.n)]));
  for (const id of ids) {
    const mine = rowsAll.filter((r) => r.accountId === id);
    const open = mine.filter((r) => r.status === 'fail' && !r.muted && catalog.byId.get(r.ruleId)?.enabled !== false).length;
    await ctx.db
      .update(postureAccounts)
      .set({ resourceCount: resourceCount.get(id) ?? 0, openFindings: open, score: postureScore(mine, catalog).score })
      .where(eq(postureAccounts.id, id));
  }
}

/** Scores and trend after a change that does not involve a scan (mute, rule toggle). */
export async function refreshScores(ctx: Ctx, catalog?: Catalog): Promise<void> {
  const cat = catalog ?? (await loadCatalog(ctx));
  const evalRows = await loadEvalRows(ctx);
  await refreshAccountStats(ctx, cat, evalRows);
  await recordTrend(ctx, cat, Date.now(), evalRows);
}

// ------------------------------------------------------------------------------------ re-evaluation

/** The stored inventory of an account as a collection result (re-evaluates rules without cloud calls). */
export async function storedInventory(ctx: Ctx, accountId: string): Promise<CollectResult> {
  const list = await ctx.db
    .select({
      resourceId: postureResources.resourceId,
      type: postureResources.type,
      name: postureResources.name,
      region: postureResources.region,
      tags: postureResources.tags,
      config: postureResources.config,
      relationships: postureResources.relationships,
    })
    .from(postureResources)
    .where(and(eq(postureResources.accountId, accountId), isNull(postureResources.deletedAt)));
  return { resources: list, errors: [], incompleteTypes: [] };
}

/**
 * Re-evaluates the rule catalog against the stored inventory of every enabled, already scanned
 * account (after a rule is enabled, edited or created). No cloud API is called.
 */
export async function reevaluateAll(ctx: Ctx): Promise<PostureScan[]> {
  const accounts = await ctx.db
    .select({ id: postureAccounts.id })
    .from(postureAccounts)
    .where(and(eq(postureAccounts.enabled, true), isNotNull(postureAccounts.lastScanAt)));
  const out: PostureScan[] = [];
  for (const a of accounts) {
    if (running.has(a.id)) continue;
    try {
      out.push(await runScan(ctx, a.id, { trigger: 'rules', collect: () => storedInventory(ctx, a.id) }));
    } catch (err) {
      ctx.log.warn(`cspm: re-evaluating account ${a.id} failed: ${errorMessage(err)}`);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------ accounts and scheduling

/**
 * Creates posture accounts for connected AWS, Google Cloud and Azure accounts and for Kubernetes
 * clusters reporting to Opsvorn. New accounts start disabled: scanning is opt-in per account.
 */
export async function syncAccounts(ctx: Ctx): Promise<void> {
  const [clouds, existing] = await Promise.all([
    ctx.db
      .select({ id: cloudAccounts.id, provider: cloudAccounts.provider, name: cloudAccounts.name, externalId: cloudAccounts.externalId })
      .from(cloudAccounts)
      .where(inArray(cloudAccounts.provider, ['aws', 'gcp', 'azure'])),
    ctx.db.select({ id: postureAccounts.id, key: postureAccounts.key, name: postureAccounts.name, externalId: postureAccounts.externalId }).from(postureAccounts),
  ]);
  const byKey = new Map(existing.map((e) => [e.key, e]));
  const upsert = async (key: string, values: Omit<typeof postureAccounts.$inferInsert, 'key'>) => {
    const prev = byKey.get(key);
    if (!prev) {
      await ctx.db
        .insert(postureAccounts)
        .values({ key, ...values, enabled: false, status: 'disabled' })
        .onConflictDoNothing();
    } else if (prev.name !== values.name || (values.externalId && prev.externalId !== values.externalId)) {
      await ctx.db
        .update(postureAccounts)
        .set({ name: values.name, ...(values.externalId ? { externalId: values.externalId } : {}), updatedAt: new Date() })
        .where(eq(postureAccounts.id, prev.id));
    }
  };
  for (const c of clouds) {
    await upsert(`cloud:${c.id}`, { kind: 'cloud', cloudAccountId: c.id, provider: c.provider, name: c.name, externalId: c.externalId });
  }
  const source = postureKubernetesSource();
  if (source) {
    try {
      for (const c of await source.clusters(ctx)) {
        if (!c.name) continue;
        await upsert(`k8s:${c.name}`, { kind: 'kubernetes', provider: 'kubernetes', name: c.name, externalId: c.externalId ?? c.name });
      }
    } catch (err) {
      ctx.log.warn(`cspm: listing Kubernetes clusters failed: ${errorMessage(err)}`);
    }
  }
}

/** Scans enabled accounts whose next scan is due, one after the other. */
export async function scanDueAccounts(ctx: Ctx, now = Date.now()): Promise<number> {
  await syncAccounts(ctx);
  const due = await ctx.db
    .select({ id: postureAccounts.id })
    .from(postureAccounts)
    .where(and(eq(postureAccounts.enabled, true), or(isNull(postureAccounts.nextScanAt), lte(postureAccounts.nextScanAt, new Date(now)))))
    .orderBy(asc(postureAccounts.nextScanAt));
  let scanned = 0;
  for (const a of due) {
    if (running.has(a.id)) continue;
    try {
      await runScan(ctx, a.id, { trigger: 'schedule' });
      scanned++;
    } catch (err) {
      ctx.log.warn(`cspm: scheduled scan of ${a.id} failed: ${errorMessage(err)}`);
    }
  }
  return scanned;
}

/** Drops configuration history, scans and deleted resources past the retention, old trend days and IaC scans. */
export async function pruneHistory(ctx: Ctx, now = Date.now()): Promise<void> {
  const settings = await loadSettingsRow(ctx);
  const cutoff = new Date(now - Math.max(1, settings.snapshotRetentionDays) * DAY);
  await ctx.db.delete(postureSnapshots).where(lt(postureSnapshots.at, cutoff));
  await ctx.db.delete(postureScans).where(and(lt(postureScans.startedAt, cutoff), sql`${postureScans.status} <> 'running'`));
  await ctx.db.delete(postureResources).where(and(isNotNull(postureResources.deletedAt), lt(postureResources.deletedAt, cutoff)));
  await ctx.db.delete(postureTrend).where(lt(postureTrend.day, utcDay(now - 400 * DAY)));
  const keep = await ctx.db.select({ id: postureIacScans.id }).from(postureIacScans).orderBy(sql`${postureIacScans.createdAt} desc`).limit(500);
  if (keep.length === 500) await ctx.db.delete(postureIacScans).where(notInArray(postureIacScans.id, keep.map((k) => k.id)));
  // Scans left running by a crashed process.
  await ctx.db
    .update(postureScans)
    .set({ status: 'error', finishedAt: new Date(now), errors: [{ scope: 'scan', message: 'The scan was interrupted' }] })
    .where(and(eq(postureScans.status, 'running'), lt(postureScans.startedAt, new Date(now - 6 * 3600_000))));
}
