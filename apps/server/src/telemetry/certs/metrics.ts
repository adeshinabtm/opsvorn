// Certificate and domain gauges, so expiry and grades can be graphed, put on dashboards and used in
// metric monitors like any other series.
import { ne } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { certDomains, services } from '../../db/schema';
import { CERT_STATUSES, DAY_MS, type CertStatus } from '../../shared/certs';
import { writeMetrics, type MetricSampleInput } from '../metrics/store';
import { loadCertSettings } from './settings';
import { endpointName, endpointRows, liveStatus } from './store';

const round = (n: number) => Math.round(n * 100) / 100;

export async function certMetricSamples(ctx: Ctx, now = Date.now()): Promise<MetricSampleInput[]> {
  const [rows, domains, svcs, settings] = await Promise.all([
    endpointRows(ctx),
    ctx.db.select().from(certDomains).where(ne(certDomains.source, 'ignored')),
    ctx.db.select({ id: services.id, name: services.name }).from(services),
    loadCertSettings(ctx.db),
  ]);
  const serviceName = new Map(svcs.map((s) => [s.id, s.name]));
  // Tagged with the service alerts go to, so series line up with paging.
  const serviceOf = (id: string | null) => serviceName.get(id ?? settings.defaultServiceId ?? '');
  const samples: MetricSampleInput[] = [];
  const byStatus = Object.fromEntries(CERT_STATUSES.map((s) => [s, 0])) as Record<CertStatus, number>;
  for (const r of rows) {
    if (!r.enabled) continue;
    byStatus[liveStatus(r.status as CertStatus, r.notAfter, now)] += 1;
    if (!r.lastScanAt) continue;
    const tags: Record<string, string> = { endpoint: endpointName(r), host: r.host, port: String(r.port) };
    const svc = serviceOf(r.serviceId);
    if (svc) tags.service = svc;
    if (r.issuer) tags.issuer = r.issuer;
    if (r.notAfter) {
      samples.push({
        name: 'certs.days_to_expiry',
        kind: 'gauge',
        timestamp: now,
        value: round((r.notAfter.getTime() - now) / DAY_MS),
        tags,
        unit: 'day',
        description: 'Days until the certificate served by the endpoint expires (negative once expired)',
      });
    }
    if (r.score !== null) {
      samples.push({ name: 'certs.grade_score', kind: 'gauge', timestamp: now, value: r.score, tags, description: 'TLS configuration score of the endpoint (0-100)' });
    }
    samples.push({
      name: 'certs.reachable',
      kind: 'gauge',
      timestamp: now,
      value: r.consecutiveFailures === 0 ? 1 : 0,
      tags,
      description: '1 when the latest TLS handshake with the endpoint succeeded',
    });
  }
  for (const status of CERT_STATUSES) {
    samples.push({ name: 'certs.endpoints', kind: 'gauge', timestamp: now, value: byStatus[status], tags: { status }, description: 'Enabled certificate endpoints by status' });
  }
  for (const d of domains) {
    if (!d.expiresAt) continue;
    const tags: Record<string, string> = { domain: d.domain };
    if (d.registrar) tags.registrar = d.registrar;
    const svc = serviceOf(d.serviceId);
    if (svc) tags.service = svc;
    samples.push({
      name: 'certs.domain.days_to_expiry',
      kind: 'gauge',
      timestamp: now,
      value: round((d.expiresAt.getTime() - now) / DAY_MS),
      tags,
      unit: 'day',
      description: 'Days until the domain registration expires',
    });
  }
  return samples;
}

export async function writeCertMetrics(ctx: Ctx, now = Date.now()): Promise<number> {
  const samples = await certMetricSamples(ctx, now);
  if (!samples.length) return 0;
  await writeMetrics(ctx, samples);
  return samples.length;
}
