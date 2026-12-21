// Network path tests: a traceroute to a target on a schedule, with per-hop latency and loss, hop
// names from the address index, path change detection (a new route must be seen twice in a row)
// and paging when the target stops answering. Due tests are run by a leader-only loop.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { and, asc, desc, eq, isNull, lte, or } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import { networkPathRuns, networkPathTests, services } from '../../db/schema';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import type { PathHop, PathRun, PathStatus, PathTest, PathTestDetail } from '../../shared/network';
import { writeChangeEvent } from '../insights/events';
import { writeMetrics, type MetricSampleInput } from '../metrics/store';
import { networkEnricher } from './enrich';
import { normalizeIp } from './ip';

/** Consecutive unreachable runs before the test's service is paged. */
export const PATH_UNREACHABLE_AFTER = 3;
const RUN_CONCURRENCY = 4;
const RUN_TIMEOUT_MS = 60_000;
const TRACEROUTES = ['traceroute', '/usr/sbin/traceroute', '/usr/bin/traceroute', '/usr/local/bin/traceroute'];
const TARGET_RE = /^(?=.{1,253}$)[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

export interface RawHop {
  ttl: number;
  ip: string | null;
  rtts: (number | null)[];
}

export interface TracerouteResult {
  /** Address the target resolved to (null when unknown). */
  targetIp: string | null;
  hops: RawHop[];
  /** The command could not run or the target could not be resolved. */
  error?: string;
  /** No traceroute binary on this server. */
  unsupported?: boolean;
}

export type PathRunner = (target: string, opts: { maxHops: number }) => Promise<TracerouteResult>;

const runners = new WeakMap<Ctx, PathRunner>();

/** Replaces the traceroute command (tests); null restores it. */
export function setPathRunner(ctx: Ctx, runner: PathRunner | null): void {
  if (runner) runners.set(ctx, runner);
  else runners.delete(ctx);
}

export function isValidTarget(target: string): boolean {
  return TARGET_RE.test(target);
}

/** Parses `traceroute -n` output (BSD / macOS and Linux formats, multi-responder hops). */
export function parseTraceroute(stdout: string, stderr = ''): Omit<TracerouteResult, 'error' | 'unsupported'> {
  const header = /traceroute to \S+ \(([^)]+)\)/.exec(`${stderr}\n${stdout}`);
  const targetIp = header ? normalizeIp(header[1]!) : null;
  const hops: (RawHop & { counts: Map<string, number> })[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    let hop = hops[hops.length - 1];
    let rest: string;
    if (m) {
      hop = { ttl: Number(m[1]), ip: null, rtts: [], counts: new Map() };
      hops.push(hop);
      rest = m[2]!;
    } else if (hop && /^\s+[0-9a-f:.(]/i.test(line)) {
      rest = line;
    } else continue;
    const tokens = rest.trim().split(/\s+/);
    let current: string | null = null;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t === '*') {
        hop.rtts.push(null);
      } else if (/^\d+(\.\d+)?$/.test(t) && tokens[i + 1] === 'ms') {
        hop.rtts.push(Number(t));
        if (current) hop.counts.set(current, (hop.counts.get(current) ?? 0) + 1);
        i++;
      } else {
        const ip = normalizeIp(t.replace(/^\((.*)\)$/, '$1'));
        if (ip) current = ip;
      }
    }
  }
  return {
    targetIp,
    hops: hops.map(({ counts, ...h }) => {
      let best: string | null = null;
      for (const [ip, n] of counts) if (!best || n > counts.get(best)!) best = ip;
      return { ...h, ip: best };
    }),
  };
}

export function runTraceroute(target: string, opts: { maxHops: number }): Promise<TracerouteResult> {
  const args = ['-n', '-q', '3', '-w', '1', '-m', String(opts.maxHops), target];
  const attempt = (i: number): Promise<TracerouteResult> =>
    new Promise((resolve) => {
      if (i >= TRACEROUTES.length) {
        resolve({ targetIp: null, hops: [], unsupported: true, error: 'traceroute is not installed on the server' });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawn(TRACEROUTES[i]!, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
      child.stdout.on('data', (d: Buffer) => {
        if (stdout.length < 200_000) stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < 20_000) stderr += d.toString('utf8');
      });
      child.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (err.code === 'ENOENT') resolve(attempt(i + 1));
        else resolve({ targetIp: null, hops: [], error: errorMessage(err) });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        const parsed = parseTraceroute(stdout, stderr);
        const problem = stderr
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l && !/^traceroute to /.test(l) && !/^traceroute: Warning/i.test(l));
        if (!parsed.hops.length && code !== 0) resolve({ ...parsed, error: problem || `traceroute exited with code ${code}` });
        else resolve(parsed);
      });
    });
  return attempt(0);
}

// ---------------------------------------------------------------- views

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function pathTestView(row: typeof networkPathTests.$inferSelect): PathTest {
  return {
    id: row.id,
    name: row.name,
    target: row.target,
    maxHops: row.maxHops,
    intervalSeconds: row.intervalSeconds,
    enabled: row.enabled,
    tags: row.tags ?? {},
    serviceId: row.serviceId,
    severity: row.severity,
    status: row.status as PathStatus,
    lastRunAt: iso(row.lastRunAt),
    nextRunAt: iso(row.nextRunAt),
    lastLatencyMs: row.lastLatencyMs,
    lastLossPct: row.lastLossPct,
    lastHopCount: row.lastHopCount,
    lastHops: row.lastHops ?? [],
    lastChangeAt: iso(row.lastChangeAt),
    lastError: row.lastError,
    failures: row.failures,
    createdAt: row.createdAt.toISOString(),
  };
}

function runView(row: typeof networkPathRuns.$inferSelect): PathRun {
  return {
    id: row.id,
    ts: row.ts.toISOString(),
    reached: row.reached,
    latencyMs: row.latencyMs,
    lossPct: row.lossPct,
    hopCount: row.hopCount,
    hops: row.hops ?? [],
    pathHash: row.pathHash,
    changed: row.changed,
    error: row.error,
  };
}

export async function listPathTests(ctx: Ctx): Promise<PathTest[]> {
  const rows = await ctx.db.select().from(networkPathTests).orderBy(asc(networkPathTests.name));
  return rows.map(pathTestView);
}

export async function pathTestDetail(ctx: Ctx, id: string, limit = 100): Promise<PathTestDetail | null> {
  const [row] = await ctx.db.select().from(networkPathTests).where(eq(networkPathTests.id, id));
  if (!row) return null;
  const runs = (await ctx.db.select().from(networkPathRuns).where(eq(networkPathRuns.testId, id)).orderBy(desc(networkPathRuns.ts), desc(networkPathRuns.id)).limit(limit)).map(runView);
  const paths = new Map<string, PathTestDetail['paths'][number]>();
  for (const r of runs) {
    if (!r.pathHash || !r.reached) continue;
    const p = paths.get(r.pathHash);
    if (p) {
      p.runs++;
      p.firstSeen = r.ts;
    } else paths.set(r.pathHash, { hash: r.pathHash, hops: r.hops.map((h) => h.ip), firstSeen: r.ts, lastSeen: r.ts, runs: 1 });
  }
  return { ...pathTestView(row), runs, paths: [...paths.values()] };
}

// ---------------------------------------------------------------- CRUD

export interface PathTestInput {
  name: string;
  target: string;
  maxHops?: number;
  intervalSeconds?: number;
  enabled?: boolean;
  tags?: Record<string, string>;
  serviceId?: string | null;
  severity?: string;
}

async function checkPathInput(ctx: Ctx, input: Partial<PathTestInput>): Promise<void> {
  if (input.target !== undefined && !isValidTarget(input.target)) throw badRequest('Target must be a hostname or an IP address');
  if (input.serviceId) {
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, input.serviceId));
    if (!svc) throw badRequest('Unknown service');
  }
}

export async function createPathTest(ctx: Ctx, input: PathTestInput): Promise<PathTest> {
  await checkPathInput(ctx, input);
  const enabled = input.enabled ?? true;
  const [row] = await ctx.db
    .insert(networkPathTests)
    .values({
      name: input.name,
      target: input.target,
      maxHops: input.maxHops ?? 20,
      intervalSeconds: input.intervalSeconds ?? 300,
      enabled,
      tags: input.tags ?? {},
      serviceId: input.serviceId ?? null,
      severity: input.severity ?? 'high',
      status: enabled ? 'pending' : 'paused',
      nextRunAt: enabled ? new Date() : null,
    })
    .returning();
  return pathTestView(row!);
}

const pathKey = (id: string) => `network:path:${id}`;

export async function updatePathTest(ctx: Ctx, id: string, patch: Partial<PathTestInput>): Promise<PathTest> {
  return ctx.mutex.run(pathKey(id), async () => {
    const [prev] = await ctx.db.select().from(networkPathTests).where(eq(networkPathTests.id, id));
    if (!prev) throw notFound('Path test');
    await checkPathInput(ctx, patch);
    const set: Partial<typeof networkPathTests.$inferInsert> = { updatedAt: new Date() };
    for (const k of ['name', 'target', 'maxHops', 'intervalSeconds', 'tags', 'severity'] as const) {
      if (patch[k] !== undefined) (set as Record<string, unknown>)[k] = patch[k];
    }
    if (patch.serviceId !== undefined) set.serviceId = patch.serviceId;
    if (patch.target !== undefined && patch.target !== prev.target) {
      // A new target is a new path: forget the old one.
      set.pathHash = null;
      set.failures = 0;
      set.nextRunAt = prev.enabled ? new Date() : null;
    }
    if (patch.enabled !== undefined && patch.enabled !== prev.enabled) {
      set.enabled = patch.enabled;
      set.status = patch.enabled ? 'pending' : 'paused';
      set.nextRunAt = patch.enabled ? new Date() : null;
      set.failures = 0;
    }
    const [row] = await ctx.db.update(networkPathTests).set(set).where(eq(networkPathTests.id, id)).returning();
    if (prev.serviceId && (prev.serviceId !== row!.serviceId || !row!.enabled || set.target !== undefined)) {
      await resolveServiceAlerts(ctx, prev.serviceId, pathKey(id), 'network').catch(() => 0);
    }
    return pathTestView(row!);
  });
}

export async function deletePathTest(ctx: Ctx, id: string): Promise<void> {
  const [row] = await ctx.db.delete(networkPathTests).where(eq(networkPathTests.id, id)).returning();
  if (!row) throw notFound('Path test');
  if (row.serviceId) await resolveServiceAlerts(ctx, row.serviceId, pathKey(id), 'network').catch(() => 0);
}

// ---------------------------------------------------------------- runs

/** Stable identity of a route: the answering hops in order (silent hops are ignored). */
export function pathHashOf(hops: Pick<PathHop, 'ip'>[]): string | null {
  const ips = hops.map((h) => h.ip).filter((ip): ip is string => !!ip);
  return ips.length ? crypto.createHash('sha1').update(ips.join('>')).digest('hex').slice(0, 16) : null;
}

function toHops(ctx: Ctx, raw: RawHop[]): PathHop[] {
  const enricher = networkEnricher(ctx);
  return raw.map((h) => {
    const answered = h.rtts.filter((r): r is number => r !== null);
    const info = h.ip ? enricher.lookup(h.ip) : null;
    return {
      ttl: h.ttl,
      ip: h.ip,
      name: info?.name ?? (h.ip ? enricher.hostname(h.ip) : null),
      rttMs: answered.length ? Math.round((answered.reduce((a, b) => a + b, 0) / answered.length) * 1000) / 1000 : null,
      lossPct: h.rtts.length ? Math.round(((h.rtts.length - answered.length) / h.rtts.length) * 1000) / 10 : 100,
      rtts: h.rtts,
    };
  });
}

/** Runs one path test now and records the result. */
export async function runPathTest(ctx: Ctx, id: string): Promise<PathRun> {
  return ctx.mutex.run(pathKey(id), async () => {
    const [test] = await ctx.db.select().from(networkPathTests).where(eq(networkPathTests.id, id));
    if (!test) throw notFound('Path test');
    await networkEnricher(ctx).ensure(5 * 60_000);
    const runner = runners.get(ctx) ?? runTraceroute;
    let result: TracerouteResult;
    try {
      result = await runner(test.target, { maxHops: test.maxHops });
    } catch (err) {
      result = { targetIp: null, hops: [], error: errorMessage(err) };
    }
    return recordRun(ctx, test, result);
  });
}

async function recordRun(ctx: Ctx, test: typeof networkPathTests.$inferSelect, result: TracerouteResult): Promise<PathRun> {
  const now = new Date();
  const hops = toHops(ctx, result.hops);
  const targetIp = result.targetIp ?? normalizeIp(test.target);
  const lastIdx = targetIp ? hops.findIndex((h) => h.ip === targetIp) : -1;
  const reached = !result.error && lastIdx >= 0;
  const path = reached ? hops.slice(0, lastIdx + 1) : hops;
  const final = reached ? path[path.length - 1]! : null;
  const latencyMs = final?.rttMs ?? null;
  const lossPct = reached ? final!.lossPct : result.error ? null : 100;
  const hash = pathHashOf(path);

  // A different route becomes the path once two runs in a row took it (ECMP flaps are ignored).
  let changed = false;
  let pathHash = test.pathHash;
  let before: PathHop[] | null = null;
  if (reached && hash) {
    if (!pathHash) pathHash = hash;
    else if (hash !== pathHash) {
      const [prevRun] = await ctx.db
        .select({ pathHash: networkPathRuns.pathHash, reached: networkPathRuns.reached })
        .from(networkPathRuns)
        .where(eq(networkPathRuns.testId, test.id))
        .orderBy(desc(networkPathRuns.ts), desc(networkPathRuns.id))
        .limit(1);
      if (prevRun?.reached && prevRun.pathHash === hash) {
        // The previous run already took the new route: "before" is the last run over the old one.
        const [established] = await ctx.db
          .select({ hops: networkPathRuns.hops })
          .from(networkPathRuns)
          .where(and(eq(networkPathRuns.testId, test.id), eq(networkPathRuns.pathHash, pathHash)))
          .orderBy(desc(networkPathRuns.ts), desc(networkPathRuns.id))
          .limit(1);
        before = established?.hops ?? null;
        changed = true;
        pathHash = hash;
      }
    }
  }

  let status: PathStatus;
  if (result.unsupported) status = 'unsupported';
  else if (result.error) status = 'error';
  else status = reached ? 'reachable' : 'unreachable';
  const failures = status === 'unreachable' ? test.failures + 1 : status === 'reachable' ? 0 : test.failures;

  const [run] = await ctx.db
    .insert(networkPathRuns)
    .values({ testId: test.id, ts: now, reached, latencyMs, lossPct, hopCount: path.length, hops: path, pathHash: hash, changed, error: result.error ?? null })
    .returning();
  await ctx.db
    .update(networkPathTests)
    .set({
      status,
      failures,
      lastRunAt: now,
      nextRunAt: new Date(now.getTime() + test.intervalSeconds * 1000),
      lastLatencyMs: latencyMs,
      lastLossPct: lossPct,
      lastHopCount: path.length,
      lastHops: path,
      pathHash,
      lastChangeAt: changed ? now : test.lastChangeAt,
      lastError: result.error ?? (reached ? null : `${test.target} did not answer within ${test.maxHops} hops`),
      updatedAt: now,
    })
    .where(eq(networkPathTests.id, test.id));

  const tags = { ...(test.tags as Record<string, string>), path_test: test.name, target: test.target };
  const samples: MetricSampleInput[] = [];
  if (status === 'reachable' || status === 'unreachable') {
    samples.push({ name: 'network.path.reachable', kind: 'gauge', timestamp: now.getTime(), value: reached ? 1 : 0, tags });
    samples.push({ name: 'network.path.hops', kind: 'gauge', timestamp: now.getTime(), value: path.length, tags });
    if (lossPct !== null) samples.push({ name: 'network.path.loss', kind: 'gauge', timestamp: now.getTime(), value: lossPct, tags, unit: 'percent' });
    if (latencyMs !== null) samples.push({ name: 'network.path.latency', kind: 'gauge', timestamp: now.getTime(), value: latencyMs, tags, unit: 'millisecond' });
  }
  if (samples.length) await writeMetrics(ctx, samples).catch((err: unknown) => ctx.log.warn(`network: storing path metrics failed: ${errorMessage(err)}`));

  const url = `/network/paths/${test.id}`;
  const base = { ts: now.getTime(), kind: 'infrastructure' as const, service: test.tags?.service ?? null, source: 'network-path', url, aggregationKey: pathKey(test.id), meta: { pathTestId: test.id } };
  try {
    if (changed) {
      const route = (hs: PathHop[]) => hs.map((h) => h.ip ?? '*').join(' → ');
      await writeChangeEvent(ctx, {
        ...base,
        title: `Path to ${test.target} changed (${test.name})`,
        text: `Before: ${before ? route(before) : '(no longer recorded)'}\nAfter: ${route(path)}`,
        tags: { source: 'network-path', path_test: test.name },
        alertType: 'warning',
      });
    }
    if (status === 'unreachable' && failures === PATH_UNREACHABLE_AFTER) {
      await writeChangeEvent(ctx, { ...base, title: `${test.target} is unreachable (${test.name})`, text: hops.map((h) => `${h.ttl} ${h.ip ?? '*'}`).join('\n'), tags: { source: 'network-path', path_test: test.name }, alertType: 'error' });
    } else if (status === 'reachable' && test.failures >= PATH_UNREACHABLE_AFTER) {
      await writeChangeEvent(ctx, { ...base, title: `${test.target} is reachable again (${test.name})`, tags: { source: 'network-path', path_test: test.name }, alertType: 'success' });
    }
    if (test.serviceId) {
      if (status === 'unreachable' && failures >= PATH_UNREACHABLE_AFTER) {
        const lastHop = [...hops].reverse().find((h) => h.ip);
        await createAlert(ctx, {
          serviceId: test.serviceId,
          summary: `${test.target} is unreachable (${test.name})`,
          details: `${failures} consecutive traceroutes did not reach ${test.target}.${lastHop ? ` The last answering hop was ${lastHop.ip}${lastHop.name ? ` (${lastHop.name})` : ''} at hop ${lastHop.ttl}.` : ''}`,
          severity: test.severity as 'high',
          source: 'network',
          dedupKey: pathKey(test.id),
          meta: { pathTestId: test.id, url },
        });
      } else if (status === 'reachable' && test.failures > 0) {
        await resolveServiceAlerts(ctx, test.serviceId, pathKey(test.id), 'network');
      }
    }
  } catch (err) {
    ctx.log.warn(`network: path test ${test.name} follow-up failed: ${errorMessage(err)}`);
  }
  return runView(run!);
}

/** Runs every enabled path test that is due (leader loop). */
export async function runDuePathTests(ctx: Ctx, now = new Date()): Promise<number> {
  const due = await ctx.db
    .select({ id: networkPathTests.id })
    .from(networkPathTests)
    .where(and(eq(networkPathTests.enabled, true), or(isNull(networkPathTests.nextRunAt), lte(networkPathTests.nextRunAt, now))))
    .orderBy(asc(networkPathTests.nextRunAt))
    .limit(50);
  let next = 0;
  const worker = async () => {
    while (next < due.length) {
      const { id } = due[next++]!;
      try {
        await runPathTest(ctx, id);
      } catch (err) {
        ctx.log.warn(`network: path test ${id} failed: ${errorMessage(err)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RUN_CONCURRENCY, due.length) }, worker));
  return due.length;
}
