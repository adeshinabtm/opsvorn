// Scanning orchestration: one endpoint on demand, and the due ones in the background.
import { and, asc, eq, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { certDomains, certEndpoints, monitors } from '../../db/schema';
import { Semaphore } from '../../engine/pool';
import { errorMessage } from '../../lib/util';
import { callLocation, LocationUnavailable } from '../../runner/calls';
import { CERT_ENDPOINT_KINDS, parseConnectAddress, type CertEndpointKind, type CertScanResult, type CertSettings } from '../../shared/certs';
import { announceChanges, resolveEndpointAlerts, serviceIdSet, syncDomainAlerts, syncEndpointAlerts } from './alerts';
import { scanEndpoint, splitPemBundle, type ScanOptions, type ScanTarget } from './scanner';
import { extraCaList, loadCertSettings } from './settings';
import { applyScan, endpointRows, scanLocations, visibleEndpoint, type ChangeRow, type EndpointRow } from './store';

/** How soon an endpoint is tried again when the location that scans it was unavailable. */
const UNAVAILABLE_RETRY_MS = 5 * 60_000;

export function scanTarget(row: Pick<EndpointRow, 'host' | 'port' | 'servername' | 'address' | 'kind'>): ScanTarget {
  const via = row.address ? parseConnectAddress(row.address) : null;
  return {
    host: row.host,
    port: row.port,
    servername: row.servername || null,
    address: via ? via.host : row.address,
    connectPort: via?.port ?? null,
    kind: (CERT_ENDPOINT_KINDS as readonly string[]).includes(row.kind) ? (row.kind as CertEndpointKind) : 'https',
  };
}

export interface ScanOutcome {
  row: EndpointRow;
  result: CertScanResult;
  changes: ChangeRow[];
}

/** Certificate authorities the endpoint's own TLS monitors trust. */
async function monitorCas(ctx: Ctx, row: EndpointRow): Promise<string[]> {
  if (!row.monitorIds?.length) return [];
  const linked = await ctx.db
    .select({ config: monitors.config })
    .from(monitors)
    .where(and(inArray(monitors.id, row.monitorIds), eq(monitors.type, 'tls')));
  return linked.flatMap((m) => {
    const { ca } = m.config as { ca?: unknown };
    return typeof ca === 'string' && ca.trim() ? splitPemBundle(ca) : [];
  });
}

/** Runs the scan where the endpoint is read from. Rejects with LocationUnavailable when that private location can't. */
async function runScan(ctx: Ctx, row: EndpointRow, options: ScanOptions): Promise<CertScanResult> {
  const from = (await scanLocations(ctx, [row])).get(row.id);
  if (!from) return scanEndpoint(scanTarget(row), options);
  try {
    // The handshake, eight probes (three at a time after STARTTLS) and the certificate authority's answers.
    return await callLocation(ctx, from, 'certificate', { target: scanTarget(row), options }, Math.max(60_000, options.timeoutMs * 8));
  } catch (err) {
    // Says nothing about the endpoint, so everything known about it stays.
    await ctx.db
      .update(certEndpoints)
      .set({ lastError: errorMessage(err), nextScanAt: new Date(Date.now() + UNAVAILABLE_RETRY_MS) })
      .where(eq(certEndpoints.id, row.id));
    throw err instanceof LocationUnavailable ? err : new LocationUnavailable(errorMessage(err));
  }
}

/**
 * Scans one endpoint now and records the outcome: history, changes (announced), alerts.
 * Scans of the same endpoint never overlap. Null when the endpoint does not exist (any more).
 */
export async function scanEndpointById(ctx: Ctx, id: string, opts: { settings?: CertSettings } = {}): Promise<ScanOutcome | null> {
  return ctx.mutex.run(`certs:scan:${id}`, async () => {
    const settings = opts.settings ?? (await loadCertSettings(ctx.db));
    const [row] = await ctx.db.select().from(certEndpoints).where(and(eq(certEndpoints.id, id), visibleEndpoint));
    if (!row) return null;
    const result = await runScan(ctx, row, { timeoutMs: settings.timeoutMs, extraCa: [...extraCaList(settings), ...(await monitorCas(ctx, row))] });
    const applied = await applyScan(ctx, row, result, settings);
    if (!applied) return null;
    try {
      await announceChanges(ctx, applied.row, applied.changes, settings);
    } catch (err) {
      ctx.log.warn(`certificates: announcing changes for ${row.host}:${row.port} failed: ${errorMessage(err)}`);
    }
    const synced = await ctx.mutex.run(`certs:alerts:${id}`, () => syncEndpointAlerts(ctx, applied.row, settings));
    return { row: synced, result, changes: applied.changes };
  });
}

// One background pass at a time per Opsvorn instance.
const passes = new WeakMap<Ctx, Promise<string[]>>();

/** Scans one batch of endpoints whose next scan is due. Returns how many were scanned. */
export async function scanDue(ctx: Ctx): Promise<number> {
  return (await duePass(ctx)).length;
}

function duePass(ctx: Ctx): Promise<string[]> {
  const running = passes.get(ctx);
  if (running) return running;
  const pass = (async () => {
    const settings = await loadCertSettings(ctx.db);
    const due = await ctx.db
      .select({ id: certEndpoints.id })
      .from(certEndpoints)
      .where(and(eq(certEndpoints.enabled, true), or(isNull(certEndpoints.nextScanAt), lte(certEndpoints.nextScanAt, new Date()))))
      .orderBy(sql`${certEndpoints.nextScanAt} asc nulls first`, asc(certEndpoints.host))
      .limit(settings.concurrency * 8);
    const gate = new Semaphore(settings.concurrency);
    await Promise.all(
      due.map((d) =>
        gate.run(async () => {
          try {
            await scanEndpointById(ctx, d.id, { settings });
          } catch (err) {
            if (!(err instanceof LocationUnavailable)) ctx.log.warn(`certificates: scan of ${d.id} failed: ${errorMessage(err)}`);
          }
        }),
      ),
    );
    return due.map((d) => d.id);
  })().finally(() => passes.delete(ctx));
  passes.set(ctx, pass);
  return pass;
}

/** Scans due endpoints batch after batch until none is left or the time budget runs out. */
export async function scanAllDue(ctx: Ctx, budgetMs = 4 * 60_000): Promise<number> {
  const until = Date.now() + budgetMs;
  const { concurrency } = await loadCertSettings(ctx.db);
  const seen = new Set<string>();
  for (;;) {
    const ids = await duePass(ctx);
    const fresh = ids.filter((id) => !seen.has(id));
    for (const id of fresh) seen.add(id);
    // Stop on a short batch, or when the batch only held endpoints whose scan could not be recorded.
    if (ids.length < concurrency * 8 || !fresh.length || Date.now() >= until) return seen.size;
  }
}

/**
 * Makes endpoints due now (all enabled ones, or the given ids); the certs-scan loop picks them up
 * (the API triggers it right away).
 */
export async function markDue(ctx: Ctx, ids?: string[]): Promise<number> {
  if (ids && !ids.length) return 0;
  const where = ids ? and(eq(certEndpoints.enabled, true), inArray(certEndpoints.id, ids)) : eq(certEndpoints.enabled, true);
  const marked = await ctx.db.update(certEndpoints).set({ nextScanAt: null }).where(where).returning({ id: certEndpoints.id });
  return marked.length;
}

/**
 * Re-evaluates alerts without scanning: thresholds are crossed as time passes, and settings
 * (thresholds, default service, policy) may have changed since the last scan.
 */
export async function evaluateAll(ctx: Ctx, now = Date.now()): Promise<void> {
  const settings = await loadCertSettings(ctx.db);
  const known = await serviceIdSet(ctx);
  for (const row of await endpointRows(ctx)) {
    if (!row.enabled && !row.alertServiceId) continue;
    try {
      await ctx.mutex.run(`certs:alerts:${row.id}`, async () => {
        // Re-read under the lock: the endpoint may have been deleted or rescanned meanwhile.
        const [fresh] = await endpointRows(ctx, eq(certEndpoints.id, row.id));
        if (fresh) await syncEndpointAlerts(ctx, fresh, settings, { now, services: known });
      });
    } catch (err) {
      ctx.log.warn(`certificates: evaluating ${row.host}:${row.port} failed: ${errorMessage(err)}`);
    }
  }
  for (const d of await ctx.db.select({ id: certDomains.id, domain: certDomains.domain }).from(certDomains).where(ne(certDomains.source, 'ignored'))) {
    try {
      await ctx.mutex.run(`certs:domain:${d.id}`, async () => {
        const [fresh] = await ctx.db.select().from(certDomains).where(and(eq(certDomains.id, d.id), ne(certDomains.source, 'ignored')));
        if (fresh) await syncDomainAlerts(ctx, fresh, settings, { now, services: known });
      });
    } catch (err) {
      ctx.log.warn(`certificates: evaluating ${d.domain} failed: ${errorMessage(err)}`);
    }
  }
}

/**
 * Deletes an endpoint after resolving its alerts. An endpoint that monitors still target becomes a
 * hidden tombstone instead, so discovery does not add it back.
 * Null when it no longer exists.
 */
export async function deleteEndpoint(ctx: Ctx, id: string): Promise<'deleted' | 'ignored' | null> {
  // Same lock order as scanEndpointById (scan, then alerts) so an in-flight scan finishes first.
  return ctx.mutex.run(`certs:scan:${id}`, () =>
    ctx.mutex.run(`certs:alerts:${id}`, async () => {
      const [row] = await endpointRows(ctx, eq(certEndpoints.id, id));
      if (!row) return null;
      await resolveEndpointAlerts(ctx, row);
      if (row.monitorIds.length && !row.orphaned) {
        await ctx.db
          .update(certEndpoints)
          .set({ source: 'ignored', enabled: false, expiryLevel: null, policyViolation: null, alertServiceId: null, nextScanAt: null, updatedAt: new Date() })
          .where(eq(certEndpoints.id, id));
        return 'ignored';
      }
      await ctx.db.delete(certEndpoints).where(eq(certEndpoints.id, id));
      return 'deleted';
    }),
  );
}
