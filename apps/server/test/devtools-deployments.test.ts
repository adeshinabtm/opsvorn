// Deployments end to end: GitHub webhooks and the deployments intake build one deployment per
// rollout, link it to the pull requests and commits it shipped (lead time), detect change failures
// (status, rollback, hotfix, alert, manual) and recoveries, and feed DORA, metrics and change events.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, changeEvents, devtoolsCommits, devtoolsPullRequests, metricPoints, metricSeries, services } from '../src/db/schema';
import type { DeploymentDetail, DeploymentList, DoraSummary } from '../src/shared/devtools';
import { checkDeploymentAlerts } from '../src/telemetry/devtools/deployments';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import { connect, DAY, deliver, fixture, HOUR, iso, shaOf, type Connected } from './devtools-helpers';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const NOW = Date.now();
/** Base of the lead time story: ten days ago, on the hour. */
const T = Math.floor((NOW - 10 * DAY) / HOUR) * HOUR;

let h: Harness;
let gh: Connected;

beforeAll(async () => {
  h = await bootIntake();
  gh = await connect(h, 'github', { name: 'acme', config: { services: [{ match: 'acme/checkout', service: 'checkout' }] } });
}, 120_000);

afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------- GitHub payload builders

const REPO = { id: 1, name: 'checkout', full_name: 'acme/checkout', html_url: 'https://github.com/acme/checkout', default_branch: 'main' };

interface CommitSpec {
  sha: string;
  message: string;
  at: number;
}

function push(branch: string, pushedAt: number, commits: CommitSpec[]): Json {
  const list = commits.map((c) => ({
    id: c.sha,
    message: c.message,
    timestamp: iso(c.at),
    author: { name: 'Dana Dev', username: 'dana' },
    url: `https://github.com/acme/checkout/commit/${c.sha}`,
  }));
  return {
    ref: `refs/heads/${branch}`,
    before: shaOf(`${branch}:before:${pushedAt}`),
    after: commits[commits.length - 1]!.sha,
    created: false,
    deleted: false,
    forced: false,
    commits: list,
    head_commit: list[list.length - 1],
    repository: { ...REPO, pushed_at: Math.floor(pushedAt / 1000) },
    sender: { login: 'dana' },
  };
}

interface PrSpec {
  number: number;
  title: string;
  head: string;
  openedAt: number;
  mergedAt?: number;
  mergeSha?: string;
  commits?: number;
  labels?: string[];
}

function pullRequest(action: string, pr: PrSpec): Json {
  const merged = pr.mergedAt !== undefined;
  return {
    action,
    number: pr.number,
    pull_request: {
      number: pr.number,
      title: pr.title,
      user: { login: 'dana' },
      html_url: `https://github.com/acme/checkout/pull/${pr.number}`,
      state: merged ? 'closed' : 'open',
      merged,
      merged_at: merged ? iso(pr.mergedAt!) : null,
      created_at: iso(pr.openedAt),
      closed_at: merged ? iso(pr.mergedAt!) : null,
      merge_commit_sha: pr.mergeSha ?? null,
      head: { ref: pr.head, sha: shaOf(`${pr.head}:head`) },
      base: { ref: 'main' },
      labels: (pr.labels ?? []).map((name) => ({ name })),
      commits: pr.commits ?? 1,
    },
    repository: REPO,
    sender: { login: 'dana' },
  };
}

interface DeploySpec {
  id: number;
  sha: string;
  version: string;
  createdAt: number;
}

function deployment(d: DeploySpec): Json {
  return {
    action: 'created',
    deployment: {
      id: d.id,
      sha: d.sha,
      ref: 'main',
      task: 'deploy',
      environment: 'production',
      production_environment: true,
      payload: { version: d.version },
      created_at: iso(d.createdAt),
      creator: { login: 'deploy-bot' },
      description: null,
    },
    repository: REPO,
    sender: { login: 'deploy-bot' },
  };
}

const deploymentStatus = (d: DeploySpec, state: string, at: number): Json => ({
  ...deployment(d),
  deployment_status: { id: d.id * 10, state, environment: 'production', created_at: iso(at), log_url: `https://github.com/acme/checkout/actions/runs/${d.id}`, description: null },
});

async function github(event: string, payload: Json): Promise<void> {
  const res = await deliver(h, gh, payload, { event });
  expect(res.statusCode, res.body).toBeLessThan(300);
}

// ---------------------------------------------------------------- intake and API helpers

interface IntakeResult {
  accepted: number;
  deployments: string[];
  errors: string[];
}

async function intake(body: unknown): Promise<IntakeResult> {
  const res = await h.send('POST', '/intake/v1/deployments', body);
  expect(res.statusCode, res.body).toBe(202);
  return res.json() as IntakeResult;
}

const detail = (id: string) => h.api<DeploymentDetail>('GET', `/devtools/deployments/${id}`);

async function eventsOf(id: string) {
  return h.opsvorn.ctx.db
    .select()
    .from(changeEvents)
    .where(sql`${changeEvents.tags} ->> 'deployment_id' = ${id}`);
}

// ---------------------------------------------------------------- lead time

describe('lead time from source control webhooks', () => {
  const p0 = shaOf('p0');
  const c1 = shaOf('c1');
  const c2 = shaOf('c2');
  const m1 = shaOf('m1');
  const d1 = shaOf('d1');
  const D0: DeploySpec = { id: 100, sha: p0, version: '2.3.0', createdAt: T - DAY };
  const D1: DeploySpec = { id: 101, sha: d1, version: '2.4.0', createdAt: T + 8 * HOUR };
  let d0Id = '';
  let d1Id = '';

  beforeAll(async () => {
    await github('push', push('main', T - DAY - HOUR, [{ sha: p0, message: 'Tune checkout retries', at: T - DAY - 2 * HOUR }]));
    await github('deployment', deployment(D0));
    await github('deployment_status', deploymentStatus(D0, 'success', T - DAY + 5 * MIN));

    await github('push', push('feat/fast-checkout', T + HOUR, [{ sha: c1, message: 'Cache cart totals', at: T }]));
    await github('push', push('feat/fast-checkout', T + 2.5 * HOUR, [{ sha: c2, message: 'Skip address lookup for saved cards', at: T + 2 * HOUR }]));
    const pr: PrSpec = { number: 7, title: 'Faster checkout', head: 'feat/fast-checkout', openedAt: T + 3 * HOUR, commits: 2 };
    await github('pull_request', pullRequest('opened', pr));
    await github('pull_request', pullRequest('closed', { ...pr, mergedAt: T + 5 * HOUR, mergeSha: m1 }));
    await github('push', push('main', T + 5 * HOUR, [{ sha: m1, message: 'Merge pull request #7 from acme/feat/fast-checkout', at: T + 5 * HOUR }]));
    await github('push', push('main', T + 6.5 * HOUR, [{ sha: d1, message: 'Fix typo in checkout copy', at: T + 6 * HOUR }]));

    await github('deployment', deployment(D1));
    // APM noticed the new version before the deploy tool reported success.
    await writeChangeEvent(h.opsvorn.ctx, {
      ts: T + 8 * HOUR + 5 * MIN,
      kind: 'deployment',
      title: 'Deployed checkout 2.4.0',
      service: 'checkout',
      env: 'prod',
      version: '2.4.0',
      source: 'apm',
      dedupKey: 'apm:deploy:checkout:prod:2.4.0',
    });
    await github('deployment_status', deploymentStatus(D1, 'success', T + 8 * HOUR + 10 * MIN));

    const list = await h.api<DeploymentList>('GET', '/devtools/deployments?service=checkout');
    expect(list.total).toBe(2);
    d1Id = list.deployments.find((d) => d.version === '2.4.0')!.id;
    d0Id = list.deployments.find((d) => d.version === '2.3.0')!.id;
  });

  it('links the pull request and the direct commit a deploy shipped, with per-stage times', async () => {
    const d = await detail(d1Id);
    expect(d).toMatchObject({ service: 'checkout', env: 'prod', repo: 'acme/checkout', sha: d1, status: 'success', provider: 'github', prCount: 1, commitCount: 3 });
    expect(d.previous).toMatchObject({ id: d0Id, version: '2.3.0' });
    expect(d.changes.map((c) => c.key).sort()).toEqual([`commit:${d1}`, 'pr:7']);
    const pr = d.changes.find((c) => c.key === 'pr:7')!;
    expect(pr).toMatchObject({ kind: 'pr', prNumber: 7, title: 'Faster checkout', sha: m1, url: 'https://github.com/acme/checkout/pull/7' });
    expect(pr.firstCommitAt).toBe(iso(T));
    expect(pr).toMatchObject({ codingMs: 3 * HOUR, reviewMs: 2 * HOUR, waitingMs: 3 * HOUR, deployingMs: 10 * MIN, leadTimeMs: 8 * HOUR + 10 * MIN });
    const commit = d.changes.find((c) => c.kind === 'commit')!;
    expect(commit).toMatchObject({ title: 'Fix typo in checkout copy', codingMs: 30 * MIN, reviewMs: 0, waitingMs: 90 * MIN, deployingMs: 10 * MIN, leadTimeMs: 2 * HOUR + 10 * MIN });
    // The deployment's lead time is the median over its changes.
    expect(d.leadTimeMs).toBe(5 * HOUR + 10 * MIN);
    expect(d.leadTime).toMatchObject({ changes: 2, totalMs: 5 * HOUR + 10 * MIN, deployingMs: 10 * MIN });
  });

  it('the first deploy seen counts only the commit it deployed', async () => {
    const d = await detail(d0Id);
    expect(d.changes).toEqual([expect.objectContaining({ kind: 'commit', sha: p0, leadTimeMs: 2 * HOUR + 5 * MIN })]);
  });

  it('writes one change event per deployment and replaces the APM-detected one', async () => {
    const events = await eventsOf(d1Id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'deployment', title: 'Deployed checkout 2.4.0 to prod', service: 'checkout', env: 'prod', version: '2.4.0', source: 'github', alertType: 'success' });
    expect(events[0]!.text).toContain('1 pull request, 3 commits');
    expect(events[0]!.tags).toMatchObject({ sha: d1, repo: 'acme/checkout', status: 'success', service: 'checkout', env: 'prod' });
    const apm = await h.opsvorn.ctx.db.select().from(changeEvents).where(eq(changeEvents.source, 'apm'));
    expect(apm).toHaveLength(0);
  });

  it('merges another tool reporting the same rollout into one deployment', async () => {
    const out = await intake({
      id: 'ship-42',
      service: 'checkout',
      repository_url: 'git@github.com:acme/checkout.git',
      env: 'production',
      sha: d1,
      started_at: iso(T + 8 * HOUR + MIN),
      finished_at: iso(T + 8 * HOUR + 9 * MIN),
      status: 'success',
    });
    expect(out.deployments).toEqual([d1Id]);
    // A redelivered status (new delivery id) changes nothing either.
    await github('deployment_status', deploymentStatus(D1, 'success', T + 8 * HOUR + 10 * MIN));
    const list = await h.api<DeploymentList>('GET', '/devtools/deployments?service=checkout');
    expect(list.total).toBe(2);
    const d = await detail(d1Id);
    expect(d.providers.sort()).toEqual(['api', 'github']);
    expect(d.externalIds.sort()).toEqual(['api:ship-42', 'github:deployment:101']);
    expect(d.startedAt).toBe(iso(T + 8 * HOUR));
    expect(d.finishedAt).toBe(iso(T + 8 * HOUR + 10 * MIN));
    expect(await eventsOf(d1Id)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- change failures

describe('change failures and recovery', () => {
  const B = T + DAY;
  const pay = (n: string, version: string, start: number, extra: Json = {}) => ({
    id: `pay-${n}`,
    service: 'payments',
    env: 'prod',
    version,
    sha: shaOf(`payments-${version}`),
    started_at: iso(start),
    finished_at: iso(start + 5 * MIN),
    ...extra,
  });

  it('redeploying an earlier version rolls back the deploys it replaced', async () => {
    const [r1] = (await intake(pay('1', '1.0.0', B))).deployments;
    const [r2] = (await intake(pay('2', '1.1.0', B + 2 * HOUR))).deployments;
    const [r3] = (await intake(pay('3', '1.0.0', B + 3 * HOUR))).deployments;
    expect(new Set([r1, r2, r3]).size).toBe(3);
    const replaced = await detail(r2!);
    expect(replaced).toMatchObject({ failed: true, failureReason: 'rollback', recoveredAt: iso(B + 3 * HOUR + 5 * MIN), recoveryMs: HOUR });
    expect(replaced.failureDetail).toContain('1.0.0');
    const rollback = await detail(r3!);
    expect(rollback).toMatchObject({ rollback: true, rollbackOfId: r2, failed: false });
    expect((await detail(r1!)).failed).toBe(false);
    const [ev] = await eventsOf(r3!);
    expect(ev!.title).toBe('Rolled back payments to 1.0.0 in prod');
    expect(ev!.tags.rollback).toBe('true');
    const [failedEv] = await eventsOf(r2!);
    expect(failedEv!.title).toBe('Deployed payments 1.1.0 to prod (Rolled back)');
  });

  it('a hotfix fails the deploy it fixes; an explicit rollback fails the previous one', async () => {
    const [r4] = (await intake(pay('4', '1.2.0', B + DAY))).deployments;
    const [r5] = (await intake(pay('5', '1.2.1', B + DAY + 2 * HOUR, { labels: ['Hotfix'] }))).deployments;
    expect(await detail(r4!)).toMatchObject({ failed: true, failureReason: 'hotfix', recoveryMs: 2 * HOUR });
    expect((await detail(r5!)).failed).toBe(false);
    const [r6] = (await intake(pay('6', '1.1.9', B + DAY + 4 * HOUR, { rollback: true }))).deployments;
    expect(await detail(r5!)).toMatchObject({ failed: true, failureReason: 'rollback', recoveryMs: 2 * HOUR });
    expect(await detail(r6!)).toMatchObject({ rollback: true, rollbackOfId: r5 });
  });

  it('a failed deploy is recovered by the next good one; a retried rollout clears its failure', async () => {
    const C = T + 3 * DAY;
    const w = (id: string, version: string, start: number, status: string, mins = 4) => ({
      id,
      service: 'worker',
      env: 'prod',
      version,
      started_at: iso(start),
      finished_at: iso(start + mins * MIN),
      status,
      description: status === 'failed' ? 'Health checks failed' : undefined,
    });
    const [w1] = (await intake(w('w-1', '3.0.0', C, 'failed'))).deployments;
    let d = await detail(w1!);
    expect(d).toMatchObject({ status: 'failed', failed: true, failureReason: 'status', failureDetail: 'Health checks failed', recoveredAt: null });
    expect((await eventsOf(w1!))[0]).toMatchObject({ title: 'Deployment of worker 3.0.0 to prod failed', alertType: 'error' });

    const [w2] = (await intake(w('w-2', '3.0.1', C + HOUR, 'success', 5))).deployments;
    d = await detail(w1!);
    expect(d).toMatchObject({ recoveredAt: iso(C + HOUR + 5 * MIN), recoveryMs: HOUR + MIN });
    expect((await detail(w2!)).failed).toBe(false);

    const [w3] = (await intake(w('w-3', '3.0.2', C + 2 * HOUR, 'failed', 3))).deployments;
    expect((await detail(w3!)).failed).toBe(true);
    const [again] = (await intake(w('w-3', '3.0.2', C + 2 * HOUR, 'success', 10))).deployments;
    expect(again).toBe(w3);
    expect(await detail(w3!)).toMatchObject({ status: 'success', failed: false, failureReason: null });
  });

  it('an alert on the on-call service after a production deploy fails it until resolved', async () => {
    const ctx = h.opsvorn.ctx;
    const [svc] = await ctx.db.insert(services).values({ name: 'Cart' }).returning();
    const start = NOW - 30 * MIN;
    const [prod] = (await intake({ service: 'cart', env: 'production', version: '9.1.0', started_at: iso(start), finished_at: iso(start + 5 * MIN) })).deployments;
    const [staging] = (await intake({ service: 'cart', env: 'staging', version: '9.1.0', started_at: iso(start), finished_at: iso(start + 5 * MIN) })).deployments;
    const [alert] = await ctx.db
      .insert(alerts)
      .values({ serviceId: svc!.id, dedupKey: 'cart-errors', summary: 'Cart error rate above 5%', createdAt: new Date(start + 15 * MIN) })
      .returning();
    expect(await checkDeploymentAlerts(ctx, NOW)).toBe(1);
    let d = await detail(prod!);
    expect(d).toMatchObject({ failed: true, failureReason: 'alert', alert: { id: alert!.id, summary: 'Cart error rate above 5%' }, recoveredAt: null });
    expect(d.failureDetail).toContain('10 min after the deploy');
    expect((await detail(staging!)).failed).toBe(false);

    await ctx.db.update(alerts).set({ status: 'resolved', resolvedAt: new Date(NOW - 5 * MIN) }).where(eq(alerts.id, alert!.id));
    expect(await checkDeploymentAlerts(ctx, NOW)).toBe(1);
    d = await detail(prod!);
    expect(d).toMatchObject({ recoveredAt: iso(NOW - 5 * MIN), recoveryMs: 20 * MIN });
    expect(await checkDeploymentAlerts(ctx, NOW)).toBe(0);
  });

  it('responders can mark a deployment failed and clear the mark', async () => {
    const [id] = (await intake({ service: 'mailer', env: 'prod', version: '1.0.0', started_at: iso(T), finished_at: iso(T + MIN) })).deployments;
    const responder = await h.addUser('Rory', 'responder');
    const viewer = await h.addUser('Vera', 'viewer');
    expect((await h.apiRaw('POST', `/devtools/deployments/${id}/failure`, { failed: true }, viewer.cookie)).statusCode).toBe(403);
    let d = await h.api<DeploymentDetail>('POST', `/devtools/deployments/${id}/failure`, { failed: true, reason: 'Broke EU invoices' }, responder.cookie);
    expect(d).toMatchObject({ failed: true, failureReason: 'manual', failureDetail: 'Broke EU invoices' });
    expect((await eventsOf(id!))[0]!.title).toBe('Deployed mailer 1.0.0 to prod (Marked failed)');
    d = await h.api<DeploymentDetail>('POST', `/devtools/deployments/${id}/failure`, { failed: false }, responder.cookie);
    expect(d).toMatchObject({ failed: false, failureReason: null });
    expect((await h.apiRaw('POST', '/devtools/deployments/00000000-0000-4000-8000-000000000000/failure', { failed: true })).statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------- DORA

describe('DORA summary', () => {
  const W = Math.floor((NOW - 40 * DAY) / HOUR) * HOUR;
  let summary: DoraSummary;

  beforeAll(async () => {
    const items: Json[] = [];
    for (let i = 0; i < 10; i++) {
      const start = W + i * DAY + HOUR;
      const sha = shaOf(`search-${i}`);
      items.push({
        id: `search-${i}`,
        service: 'search',
        env: 'production',
        version: `5.${i}.0`,
        sha,
        started_at: iso(start),
        finished_at: iso(start + 10 * MIN),
        status: 'success',
        commits: [{ sha, message: `Search change ${i}`, timestamp: iso(start - (i + 1) * HOUR) }],
      });
      if (i === 2 || i === 6) {
        const failedStart = W + i * DAY + (i === 2 ? 4 : 10) * HOUR;
        items.push({ id: `search-f${i}`, service: 'search', env: 'production', version: `5.${i}.1`, started_at: iso(failedStart), finished_at: iso(failedStart + 5 * MIN), status: 'failed' });
      }
    }
    // Not a production environment: listed, but not scored.
    items.push({ id: 'search-stg', service: 'search', env: 'staging', version: '6.0.0', started_at: iso(W + DAY), finished_at: iso(W + DAY + MIN) });
    const out = await intake({ deployments: items });
    expect(out).toMatchObject({ accepted: 13, errors: [] });
    expect(new Set(out.deployments).size).toBe(13);
    summary = await h.api<DoraSummary>('GET', `/devtools/dora?service=search&from=${W}&to=${W + 10 * DAY}`);
  });

  it('computes the four keys over production deploys', () => {
    expect(summary.envs).toEqual(['prod']);
    expect(summary.bucketMs).toBe(DAY);
    expect(summary.deploymentFrequency).toMatchObject({ value: 1, previous: 0, total: 10, services: 1, band: 'elite' });
    expect(summary.leadTime.value).toBe(5 * HOUR + 40 * MIN);
    expect(summary.leadTime.p90).toBeCloseTo(9 * HOUR + 16 * MIN, -1);
    expect(summary.leadTime.breakdown).toMatchObject({ codingMs: 5.5 * HOUR, reviewMs: 0, waitingMs: 0, deployingMs: 10 * MIN, changes: 10 });
    expect(summary.leadTime.band).toBe('elite');
    expect(summary.changeFailureRate).toMatchObject({ failed: 2, total: 12, reasons: { status: 2 }, band: 'low' });
    expect(summary.changeFailureRate.value).toBeCloseTo(100 / 6, 6);
    // Failed at +4h05 and +10h05, recovered by the next day's deploy finishing at +1h10.
    expect(summary.recoveryTime).toMatchObject({ value: 18 * HOUR + 5 * MIN, recovered: 2, open: 0, band: 'high' });
    // Ties round towards the better band: [elite, elite, high, low] → elite.
    expect(summary.band).toBe('elite');
  });

  it('daily series line up with the deploys', () => {
    expect(summary.deploymentFrequency.series).toHaveLength(10);
    expect(summary.deploymentFrequency.series.every(([, v]) => v === 1)).toBe(true);
    expect(summary.changeFailureRate.series[2]).toEqual([W + 2 * DAY, 50]);
    expect(summary.changeFailureRate.series[3]).toEqual([W + 3 * DAY, 0]);
    expect(summary.recoveryTime.series[6]).toEqual([W + 6 * DAY, 15 * HOUR + 5 * MIN]);
  });

  it('honours the environment filter and custom thresholds', async () => {
    const staging = await h.api<DoraSummary>('GET', `/devtools/dora?service=search&env=staging&from=${W}&to=${W + 10 * DAY}`);
    expect(staging.deploymentFrequency).toMatchObject({ total: 1, value: 0.1 });
    await h.api('PUT', '/devtools/settings', { dora: { thresholds: { changeFailurePct: { elite: 10, high: 20, medium: 30 } } } });
    const custom = await h.api<DoraSummary>('GET', `/devtools/dora?service=search&from=${W}&to=${W + 10 * DAY}`);
    expect(custom.changeFailureRate.band).toBe('high');
    await h.api('PUT', '/devtools/settings', { dora: { thresholds: { changeFailurePct: { elite: 5, high: 10, medium: 15 } } } });
  });

  it('emits dora.* metrics once per deployment', async () => {
    const db = h.opsvorn.ctx.db;
    const found = await db
      .select({ name: metricSeries.name, tags: metricSeries.tags, total: sql<number>`sum(${metricPoints.sum})::float8`, n: sql<number>`sum(${metricPoints.count})::int` })
      .from(metricSeries)
      .innerJoin(metricPoints, eq(metricPoints.seriesId, metricSeries.id))
      .where(and(inArray(metricSeries.name, ['dora.deployments', 'dora.lead_time', 'dora.change_failures', 'dora.recovery_time']), sql`${metricSeries.tags} ->> 'service' = 'search'`))
      .groupBy(metricSeries.name, metricSeries.tags);
    const by = (name: string, extra: Record<string, string> = {}) =>
      found.filter((f) => f.name === name && f.tags.env === 'prod' && Object.entries(extra).every(([k, v]) => f.tags[k] === v));
    expect(by('dora.deployments', { status: 'success' })[0]!.total).toBe(10);
    expect(by('dora.deployments', { status: 'failed' })[0]!.total).toBe(2);
    expect(by('dora.change_failures', { reason: 'status' })[0]!.total).toBe(2);
    expect(by('dora.lead_time')[0]!.n).toBe(10);
    expect(by('dora.recovery_time')[0]!.n).toBe(2);
    expect(by('dora.deployments')[0]!.tags).toMatchObject({ provider: 'api', service: 'search' });
  });
});

// ---------------------------------------------------------------- intake errors

describe('deployments intake', () => {
  it('requires an ingest key, JSON and at least one valid record', async () => {
    expect((await h.send('POST', '/intake/v1/deployments', { service: 'x' }, { key: null })).statusCode).toBe(401);
    const xml = await h.send('POST', '/intake/v1/deployments', '<deployment/>', { headers: { 'content-type': 'application/xml' } });
    expect(xml.statusCode).toBe(415);
    const invalid = await h.send('POST', '/intake/v1/deployments', [{ env: 'prod' }, { service: 'x', status: 'exploded' }]);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toMatch(/"service\\?" or \\?"repository_url\\?" is required/);
    const partial = await intake([{ service: 'billing', version: '1.0.0' }, { service: 'billing', sha: 'not-a-sha' }]);
    expect(partial.accepted).toBe(1);
    expect(partial.errors).toEqual(['deployments[1]: "sha" must be a hex commit id']);
    const d = await detail(partial.deployments[0]!);
    expect(d).toMatchObject({ service: 'billing', env: 'none', status: 'running', version: '1.0.0', provider: 'api' });
  });
});

describe('GitOps rollouts', () => {
  const argoBody = (phase: string, health: string, startedAt: number, finishedAt: number | null): Json => ({
    app: 'inventory-prod',
    namespace: 'argocd',
    project: 'default',
    service: 'inventory',
    env: '',
    version: '',
    repository: '',
    sources: [{ repoURL: 'https://github.com/acme/inventory.git', path: 'deploy/prod', targetRevision: 'main' }],
    revision: shaOf('inventory-rollout'),
    revisions: [],
    syncStatus: phase === 'Running' ? 'OutOfSync' : 'Synced',
    health,
    phase,
    message: phase === 'Running' ? 'waiting for healthy state' : 'successfully synced (all tasks run)',
    startedAt: iso(startedAt),
    finishedAt: finishedAt === null ? '' : iso(finishedAt),
    initiatedBy: '',
    automated: true,
    images: ['ghcr.io/acme/inventory:2.7.0'],
    destination: { server: 'https://kubernetes.default.svc', namespace: 'inventory' },
    argocdUrl: 'https://argocd.example.com',
  });

  it('Argo CD: one deployment goes running → success → failed when the app degrades after the sync', async () => {
    const argo = await connect(h, 'argocd');
    const started = NOW - 6 * MIN;
    const finished = NOW - 4 * MIN;
    expect((await deliver(h, argo, argoBody('Running', 'Progressing', started, null))).json().produced).toEqual({ deployments: 1 });
    const [running] = (await h.api<DeploymentList>('GET', '/devtools/deployments?service=inventory')).deployments;
    expect(running).toMatchObject({ status: 'running', env: 'prod', version: '2.7.0', provider: 'argocd' });
    await deliver(h, argo, argoBody('Succeeded', 'Healthy', started, finished));
    expect(await detail(running!.id)).toMatchObject({ status: 'success', finishedAt: iso(finished), url: 'https://argocd.example.com/applications/inventory-prod' });
    await deliver(h, argo, argoBody('Succeeded', 'Degraded', started, finished));
    const list = await h.api<DeploymentList>('GET', '/devtools/deployments?service=inventory');
    expect(list.total).toBe(1);
    expect(list.deployments[0]).toMatchObject({ id: running!.id, status: 'failed' });
  });
});

// ---------------------------------------------------------------- Bitbucket merge hashes

describe('Bitbucket abbreviated merge hashes', () => {
  const repository = (name: string): Json => ({ ...fixture('bitbucket', 'push').repository, name, full_name: `acme/${name}` });
  const merged = (repo: string, number: number, mergeSha: string): Json => {
    const p = fixture('bitbucket', 'pullrequest_fulfilled');
    return { ...p, repository: repository(repo), pullrequest: { ...p.pullrequest, id: number, merge_commit: { type: 'commit', hash: mergeSha.slice(0, 12) }, updated_on: iso(NOW - 20 * MIN) } };
  };
  const pushed = (repo: string, shas: string[]): Json => {
    const p = fixture('bitbucket', 'push');
    const change = p.push.changes[0];
    const commits = shas.map((hash, i) => ({ ...change.commits[0], hash, message: `Change ${i}\n`, links: {} }));
    return { ...p, repository: repository(repo), push: { changes: [{ ...change, new: { ...change.new, target: commits[0] }, commits }] } };
  };
  const prRow = async (repo: string, number: number) =>
    (await h.opsvorn.ctx.db.select().from(devtoolsPullRequests).where(and(eq(devtoolsPullRequests.repo, repo), eq(devtoolsPullRequests.number, number))))[0]!;
  const commitRow = async (repo: string, sha: string) => (await h.opsvorn.ctx.db.select().from(devtoolsCommits).where(and(eq(devtoolsCommits.repo, repo), eq(devtoolsCommits.sha, sha))))[0]!;

  it('gets the full hash whichever of the merge and the push arrives first, so deployments link the pull request', async () => {
    const bb = await connect(h, 'bitbucket');
    const send = async (event: string, payload: Json) => {
      const res = await deliver(h, bb, payload, { event });
      expect(res.statusCode, res.body).toBe(200);
    };
    const m1 = shaOf('bb-merge-1');
    const m2 = shaOf('bb-merge-2');

    await send('pullrequest:fulfilled', merged('billing', 9, m1));
    expect((await prRow('acme/billing', 9)).mergeSha).toBe(m1.slice(0, 12));
    await send('repo:push', pushed('billing', [m1, shaOf('bb-feature-1')]));
    expect((await prRow('acme/billing', 9)).mergeSha).toBe(m1);
    expect((await commitRow('acme/billing', m1)).prNumber).toBe(9);

    await send('repo:push', pushed('ledger', [m2]));
    await send('pullrequest:fulfilled', merged('ledger', 10, m2));
    expect((await prRow('acme/ledger', 10)).mergeSha).toBe(m2);
    expect((await commitRow('acme/ledger', m2)).prNumber).toBe(10);

    const out = await intake({ id: 'bb-billing-1', service: 'billing', repository_url: 'https://bitbucket.org/acme/billing', env: 'production', sha: m1, status: 'success' });
    expect((await detail(out.deployments[0]!)).changes.map((c) => c.key)).toEqual(['pr:9']);
  });
});
