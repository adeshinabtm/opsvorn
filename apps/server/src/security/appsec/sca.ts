import { and, count, desc, eq, sql, type SQL } from 'drizzle-orm';
import { appsecFindings, appsecPackages, appsecRuntimePackages, appsecSboms, appsecScans, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { rows } from '../../api/helpers';
import { badRequest, notFound } from '../../lib/util';
import { artifactScope, dependencyFindings, dependencyScope, reconcileFindings, type ReconcileResult, type ServicePackage } from './findings';
import { evaluateLicense, licenseCategory } from './licenses';
import { matchPackages, queryOsv, type PkgRef } from './osv';
import { MANIFEST_FORMATS, OSV_ECOSYSTEMS, parseManifest, type ManifestFormat, type ParsedPackage } from './parsers';
import { issueFindings } from './scans';
import { scanSecrets } from './secrets';
import { appsecSettings, getOsvState, setOsvState } from './settings';
import type { AppsecLibrary, AppsecPackage, AppsecSbom, AppsecSettings, AppsecSeverity, LibraryList, LicenseSummary, RuntimeDependency, SbomIngestResult } from './types';
import { maxVersion } from './versions';

// Software composition analysis: manifest ingestion (SBOMs and lockfiles), the per-service package
// inventory, OSV matching and the vulnerability / license findings derived from them.

const BATCH = 500;
export const MAX_MANIFEST_BYTES = 25 * 1024 * 1024;

const DEFAULT_MANIFEST: Record<ManifestFormat, string> = {
  'cyclonedx-json': 'bom.json',
  'cyclonedx-xml': 'bom.xml',
  'spdx-json': 'sbom.spdx.json',
  'spdx-tag': 'sbom.spdx',
  'package-lock': 'package-lock.json',
  'pnpm-lock': 'pnpm-lock.yaml',
  'yarn-lock': 'yarn.lock',
  requirements: 'requirements.txt',
  'pipfile-lock': 'Pipfile.lock',
  'poetry-lock': 'poetry.lock',
  'cargo-lock': 'Cargo.lock',
  'go-sum': 'go.sum',
  'go-mod': 'go.mod',
  'gemfile-lock': 'Gemfile.lock',
  'composer-lock': 'composer.lock',
  'gradle-lock': 'gradle.lockfile',
  'nuget-lock': 'packages.lock.json',
};

const clean = (v: string | null | undefined, max: number) => {
  const s = (v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return s ? s.slice(0, max) : null;
};

export interface IngestInput {
  service: string | null;
  manifest?: string | null;
  filename?: string | null;
  format?: ManifestFormat | null;
  version?: string | null;
  content: string;
  source: 'ui' | 'api' | 'ci' | 'demo';
  userId: string | null;
}

const pkgIdentity = (p: { ecosystem: string; name: string; version: string }) => `${p.ecosystem}|${p.name}|${p.version}`;

function dedupe(list: ParsedPackage[]): ParsedPackage[] {
  const out = new Map<string, ParsedPackage>();
  for (const p of list) {
    const k = pkgIdentity(p);
    const prev = out.get(k);
    if (!prev) out.set(k, { ...p });
    else {
      prev.direct ||= p.direct;
      prev.dev &&= p.dev;
      if (!prev.license && p.license) prev.license = p.license;
    }
  }
  return [...out.values()];
}

/** Stores a manifest upload, replaces the (service, manifest) inventory and refreshes the service findings. */
export async function ingestManifest(ctx: Ctx, input: IngestInput): Promise<SbomIngestResult> {
  if (!input.content.trim()) throw badRequest('the manifest is empty');
  if (Buffer.byteLength(input.content) > MAX_MANIFEST_BYTES) throw badRequest('the manifest is larger than 25 MB');
  const filename = clean(input.filename, 300);
  let parsed;
  try {
    parsed = parseManifest(input.content, filename, input.format ?? null);
  } catch (err) {
    throw badRequest((err as Error).message);
  }
  const service = clean(input.service, 200) ?? clean(parsed.name, 200);
  if (!service) throw badRequest('service is required (the SBOM does not name its application)');
  const manifest = clean(input.manifest, 300) ?? filename ?? DEFAULT_MANIFEST[parsed.format];
  const packages = dedupe(parsed.packages);
  const settings = await appsecSettings(ctx);

  return ctx.mutex.run(`appsec-sca:${service}`, async () => {
    const now = new Date();
    let added = 0;
    let removed = 0;
    const sbom = await ctx.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(appsecSboms)
        .values({
          service,
          manifest,
          format: parsed.format,
          version: clean(input.version, 100),
          source: input.source,
          packages: packages.length,
          direct: packages.filter((p) => p.direct).length,
          warnings: parsed.warnings.slice(0, 50),
          createdBy: input.userId,
          createdAt: now,
        })
        .returning();
      const old = await tx
        .select({ ecosystem: appsecPackages.ecosystem, name: appsecPackages.name, version: appsecPackages.version, firstSeen: appsecPackages.firstSeen })
        .from(appsecPackages)
        .where(and(eq(appsecPackages.service, service), eq(appsecPackages.manifest, manifest)));
      const oldByKey = new Map(old.map((o) => [pkgIdentity(o), o.firstSeen]));
      const newKeys = new Set(packages.map(pkgIdentity));
      added = packages.filter((p) => !oldByKey.has(pkgIdentity(p))).length;
      removed = [...oldByKey.keys()].filter((k) => !newKeys.has(k)).length;
      await tx.delete(appsecPackages).where(and(eq(appsecPackages.service, service), eq(appsecPackages.manifest, manifest)));
      for (let i = 0; i < packages.length; i += BATCH) {
        await tx.insert(appsecPackages).values(
          packages.slice(i, i + BATCH).map((p) => ({
            sbomId: row!.id,
            service,
            manifest,
            ecosystem: p.ecosystem,
            name: p.name,
            version: p.version,
            purl: p.purl || null,
            license: p.license,
            direct: p.direct,
            dev: p.dev,
            firstSeen: oldByKey.get(pkgIdentity(p)) ?? now,
          })),
        );
      }
      return row!;
    });

    // Lockfiles and SBOMs sometimes carry registry credentials (resolved URLs, auth headers).
    const secretIssues = scanSecrets(input.content, manifest);
    const secretScope = artifactScope('secret', service, manifest);
    if (secretIssues.length) {
      await ctx.db.insert(appsecScans).values({
        kind: 'secrets',
        service,
        filename: manifest,
        format: 'sbom',
        findings: secretIssues.length,
        rules: [...new Set(secretIssues.map((i) => i.rule))],
        source: input.source,
        createdBy: input.userId,
      });
    }
    await reconcileFindings(ctx, secretScope, issueFindings('secret', service, manifest, secretIssues, 'sbom'));

    const scan = await rescanService(ctx, service, settings);
    let createdBy: string | null = null;
    if (input.userId) {
      const [u] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, input.userId));
      createdBy = u?.name ?? null;
    }
    return {
      sbom: toSbom(sbom, createdBy, true),
      packages: packages.length,
      added,
      removed,
      findings: scan.findings,
      osv: scan.osv,
      secrets: secretIssues.length,
      warnings: parsed.warnings,
    };
  });
}

async function servicePackageRows(ctx: Ctx, service: string): Promise<ServicePackage[]> {
  return ctx.db
    .select({
      ecosystem: appsecPackages.ecosystem,
      name: appsecPackages.name,
      version: appsecPackages.version,
      license: appsecPackages.license,
      direct: appsecPackages.direct,
      dev: appsecPackages.dev,
      manifest: appsecPackages.manifest,
    })
    .from(appsecPackages)
    .where(eq(appsecPackages.service, service));
}

export interface ServiceScan {
  findings: ReconcileResult;
  osv: { queried: number; cached: number; vulns: number; error: string | null };
}

/** Re-matches a service's packages (OSV query unless ids are given) and reconciles its dependency findings. */
export async function rescanService(ctx: Ctx, service: string, settings: AppsecSettings, osvIds?: Map<string, string[]>, osvError: string | null = null): Promise<ServiceScan> {
  const pkgs = await servicePackageRows(ctx, service);
  const refs: PkgRef[] = pkgs.filter((p) => OSV_ECOSYSTEMS.has(p.ecosystem)).map((p) => ({ ecosystem: p.ecosystem, name: p.name, version: p.version }));
  let ids = osvIds;
  const osv = { queried: 0, cached: 0, vulns: 0, error: osvError };
  if (!ids) {
    const q = await queryOsv(ctx, refs, settings);
    ids = q.ids;
    Object.assign(osv, { queried: q.queried, cached: q.cached, error: q.error });
  }
  const matches = await matchPackages(ctx, refs, ids);
  const vulnIds = new Set<string>();
  for (const list of matches.values()) for (const m of list) vulnIds.add(m.vuln.id);
  osv.vulns = vulnIds.size;
  const desired = await dependencyFindings(ctx, service, pkgs, matches, settings.licenseDeny);
  const findings = await reconcileFindings(ctx, dependencyScope(service), desired);
  return { findings, osv };
}

/** Re-evaluates license findings of every service after a policy change (no OSV traffic). */
export async function relicenseAll(ctx: Ctx, settings: AppsecSettings): Promise<ReconcileResult> {
  const services = (await ctx.db.selectDistinct({ service: appsecPackages.service }).from(appsecPackages)).map((r) => r.service);
  const total: ReconcileResult = { opened: 0, reopened: 0, fixed: 0, open: 0 };
  for (const service of services) {
    const r = await ctx.mutex.run(`appsec-sca:${service}`, async () => {
      const desired = (await dependencyFindings(ctx, service, await servicePackageRows(ctx, service), new Map(), settings.licenseDeny)).filter((d) => d.kind === 'license');
      return reconcileFindings(ctx, and(eq(appsecFindings.service, service), eq(appsecFindings.kind, 'license'))!, desired);
    });
    total.opened += r.opened;
    total.reopened += r.reopened;
    total.fixed += r.fixed;
    total.open += r.open;
  }
  return total;
}

export interface SyncResult {
  services: number;
  packages: number;
  queried: number;
  fetched: number;
  error: string | null;
  findings: ReconcileResult;
}

/** Refreshes OSV data for every inventoried package and reconciles every service. */
export async function syncAll(ctx: Ctx, opts: { force?: boolean } = {}): Promise<SyncResult> {
  const settings = await appsecSettings(ctx);
  const distinct = rows<{ ecosystem: string; name: string; version: string }>(await ctx.db.execute(sql`select distinct ecosystem, name, version from appsec_packages`));
  const refs = distinct.filter((p) => OSV_ECOSYSTEMS.has(p.ecosystem));
  const q = await queryOsv(ctx, refs, settings, { force: opts.force });
  const services = (await ctx.db.selectDistinct({ service: appsecPackages.service }).from(appsecPackages)).map((r) => r.service);
  const total: ReconcileResult = { opened: 0, reopened: 0, fixed: 0, open: 0 };
  for (const service of services) {
    const r = await ctx.mutex.run(`appsec-sca:${service}`, () => rescanService(ctx, service, settings, q.ids, q.error));
    total.opened += r.findings.opened;
    total.reopened += r.findings.reopened;
    total.fixed += r.findings.fixed;
    total.open += r.findings.open;
  }
  if (settings.osvMode === 'online') {
    const prev = await getOsvState(ctx);
    await setOsvState(ctx, { lastSyncAt: q.error ? prev.lastSyncAt : new Date().toISOString(), lastError: q.error });
  }
  return { services: services.length, packages: refs.length, queried: q.queried, fetched: q.fetched, error: q.error, findings: total };
}

// ----------------------------------------------------------------------------------------- listings

export function toSbom(s: typeof appsecSboms.$inferSelect, createdBy: string | null, current: boolean): AppsecSbom {
  return {
    id: s.id,
    service: s.service,
    manifest: s.manifest,
    format: s.format,
    formatLabel: MANIFEST_FORMATS[s.format as ManifestFormat] ?? s.format,
    version: s.version,
    source: s.source,
    packages: s.packages,
    direct: s.direct,
    warnings: s.warnings,
    createdBy,
    createdAt: s.createdAt.toISOString(),
    current,
  };
}

const currentSbom = sql<boolean>`(${appsecSboms.id} = (select s2.id from appsec_sboms s2 where s2.service = ${appsecSboms.service} and s2.manifest = ${appsecSboms.manifest} order by s2.created_at desc, s2.id desc limit 1))`;

export async function listSboms(ctx: Ctx, opts: { service?: string; currentOnly?: boolean; limit: number; offset: number }): Promise<{ sboms: AppsecSbom[]; total: number }> {
  const conds: SQL[] = [];
  if (opts.service) conds.push(eq(appsecSboms.service, opts.service));
  if (opts.currentOnly) conds.push(currentSbom);
  const where = conds.length ? and(...conds) : undefined;
  const list = await ctx.db
    .select({ s: appsecSboms, name: users.name, current: currentSbom })
    .from(appsecSboms)
    .leftJoin(users, eq(users.id, appsecSboms.createdBy))
    .where(where)
    .orderBy(desc(appsecSboms.createdAt), desc(appsecSboms.id))
    .limit(opts.limit)
    .offset(opts.offset);
  const [total] = await ctx.db.select({ n: count() }).from(appsecSboms).where(where);
  return { sboms: list.map((r) => toSbom(r.s, r.name, !!r.current)), total: Number(total?.n ?? 0) };
}

export async function sbomPackages(ctx: Ctx, id: string): Promise<{ sbom: AppsecSbom; packages: AppsecPackage[] }> {
  const [row] = await ctx.db
    .select({ s: appsecSboms, name: users.name, current: currentSbom })
    .from(appsecSboms)
    .leftJoin(users, eq(users.id, appsecSboms.createdBy))
    .where(eq(appsecSboms.id, id));
  if (!row) throw notFound('SBOM');
  const pkgs = row.current ? await ctx.db.select().from(appsecPackages).where(eq(appsecPackages.sbomId, id)).orderBy(appsecPackages.ecosystem, appsecPackages.name, appsecPackages.version) : [];
  return {
    sbom: toSbom(row.s, row.name, !!row.current),
    packages: pkgs.map((p) => ({ ecosystem: p.ecosystem, name: p.name, version: p.version, purl: p.purl, license: p.license, direct: p.direct, dev: p.dev, manifest: p.manifest, firstSeen: p.firstSeen.toISOString() })),
  };
}

/** Deletes an upload. Deleting the current upload of a manifest removes that manifest from the inventory. */
export async function deleteSbom(ctx: Ctx, id: string): Promise<{ service: string; current: boolean }> {
  const [row] = await ctx.db.select({ s: appsecSboms, current: currentSbom }).from(appsecSboms).where(eq(appsecSboms.id, id));
  if (!row) throw notFound('SBOM');
  const service = row.s.service;
  await ctx.mutex.run(`appsec-sca:${service}`, async () => {
    await ctx.db.delete(appsecSboms).where(eq(appsecSboms.id, id));
    if (row.current) {
      await ctx.db.delete(appsecPackages).where(and(eq(appsecPackages.service, service), eq(appsecPackages.manifest, row.s.manifest)));
      await rescanService(ctx, service, await appsecSettings(ctx));
    }
  });
  return { service, current: !!row.current };
}

/** Keeps the 20 most recent uploads per manifest. */
export async function pruneSbomHistory(ctx: Ctx): Promise<void> {
  await ctx.db.execute(sql`
    delete from appsec_sboms where id in (
      select id from (
        select id, row_number() over (partition by service, manifest order by created_at desc, id desc) as rn from appsec_sboms
      ) ranked where rn > 20
    )`);
}

export interface LibraryFilters {
  q?: string;
  ecosystem?: string[];
  service?: string[];
  license?: string;
  vulnerable?: boolean;
  direct?: boolean;
  limit: number;
  offset: number;
}

const SEVS: AppsecSeverity[] = ['low', 'medium', 'high', 'critical'];

export async function listLibraries(ctx: Ctx, f: LibraryFilters): Promise<LibraryList> {
  const conds: SQL[] = [sql`true`];
  if (f.q?.trim()) {
    const like = `%${f.q.trim().toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    conds.push(sql`(lower(p.name) like ${like} or lower(coalesce(p.purl, '')) like ${like})`);
  }
  if (f.ecosystem?.length) conds.push(sql`p.ecosystem in ${f.ecosystem}`);
  if (f.service?.length) conds.push(sql`p.service in ${f.service}`);
  if (f.license !== undefined) conds.push(sql`p.license = ${f.license}`);
  if (f.direct !== undefined) conds.push(f.direct ? sql`p.direct` : sql`not p.direct`);
  const where = sql.join(conds, sql` and `);
  const res = await ctx.db.execute(sql`
    with vul as (
      select f.ecosystem, f.package_name as name, v.version,
             count(*)::int as n,
             max(case f.severity when 'critical' then 4 when 'high' then 3 when 'medium' then 2 when 'low' then 1 else 0 end)::int as sev,
             coalesce(jsonb_agg(distinct f.fixed_version) filter (where f.fixed_version is not null), '[]'::jsonb) as fixes
      from appsec_findings f, jsonb_array_elements_text(f.details->'versions') as v(version)
      where f.kind = 'vulnerability' and f.status in ('open', 'in_progress', 'risk_accepted')
      group by 1, 2, 3
    ),
    lib as (
      select p.ecosystem, p.name, p.version, max(p.purl) as purl, max(p.license) as license,
             bool_or(p.direct) as direct, bool_and(p.dev) as dev,
             jsonb_agg(distinct p.service) as services
      from appsec_packages p
      where ${where}
      group by 1, 2, 3
    )
    select lib.ecosystem, lib.name, lib.version, lib.purl, lib.license, lib.direct, lib.dev, lib.services,
           coalesce(vul.n, 0) as vulns, vul.sev, coalesce(vul.fixes, '[]'::jsonb) as fixes,
           exists (select 1 from appsec_runtime_packages r where r.ecosystem = lib.ecosystem and r.name = lib.name) as runtime,
           count(*) over () as total
    from lib left join vul on vul.ecosystem = lib.ecosystem and vul.name = lib.name and vul.version = lib.version
    ${f.vulnerable === true ? sql`where vul.n > 0` : f.vulnerable === false ? sql`where vul.n is null` : sql``}
    order by vul.sev desc nulls last, coalesce(vul.n, 0) desc, lib.name, lib.version
    limit ${f.limit} offset ${f.offset}`);
  type Row = { ecosystem: string; name: string; version: string; purl: string | null; license: string; direct: boolean; dev: boolean; services: string[]; vulns: number; sev: number | null; fixes: string[]; runtime: boolean; total: number | string };
  const list = rows<Row>(res);
  const ecosystems = rows<{ ecosystem: string; count: number | string }>(
    await ctx.db.execute(sql`select ecosystem, count(distinct (name, version))::int as count from appsec_packages group by ecosystem order by count desc`),
  );
  return {
    libraries: list.map(
      (r): AppsecLibrary => ({
        ecosystem: r.ecosystem,
        name: r.name,
        version: r.version,
        purl: r.purl,
        license: r.license,
        licenseCategory: licenseCategory(r.license),
        direct: !!r.direct,
        dev: !!r.dev,
        services: [...(r.services ?? [])].sort(),
        vulns: Number(r.vulns),
        maxSeverity: r.sev ? (SEVS[Number(r.sev) - 1] ?? null) : null,
        fixedVersion: maxVersion(r.ecosystem, r.fixes ?? []),
        runtime: !!r.runtime,
      }),
    ),
    total: Number(list[0]?.total ?? 0),
    ecosystems: ecosystems.map((e) => ({ ecosystem: e.ecosystem, count: Number(e.count) })),
  };
}

export async function licenseSummaries(ctx: Ctx, deny: string[]): Promise<LicenseSummary[]> {
  const res = rows<{ license: string; packages: number | string; services: string[]; names: string[] }>(
    await ctx.db.execute(sql`
      select license, count(distinct (ecosystem, name, version))::int as packages,
             jsonb_agg(distinct service) as services,
             (select jsonb_agg(n) from (select distinct p2.name as n from appsec_packages p2 where p2.license = p.license order by 1 limit 5) x) as names
      from appsec_packages p group by license order by packages desc`),
  );
  return res.map((r) => ({
    license: r.license,
    category: licenseCategory(r.license),
    denied: !!r.license && deny.length > 0 && evaluateLicense(r.license, deny).violation,
    packages: Number(r.packages),
    services: [...(r.services ?? [])].sort(),
    examples: r.names ?? [],
  }));
}

export async function listRuntimeDependencies(ctx: Ctx, service?: string): Promise<RuntimeDependency[]> {
  const list = await ctx.db
    .select()
    .from(appsecRuntimePackages)
    .where(service ? eq(appsecRuntimePackages.service, service) : undefined)
    .orderBy(appsecRuntimePackages.service, appsecRuntimePackages.ecosystem, appsecRuntimePackages.name)
    .limit(5000);
  return list.map((r) => ({
    service: r.service,
    ecosystem: r.ecosystem,
    name: r.name,
    version: r.version,
    env: r.env,
    source: r.source === 'stack' ? 'stack' : r.source === 'scope' ? 'scope' : 'runtime',
    firstSeen: r.firstSeen.toISOString(),
    lastSeen: r.lastSeen.toISOString(),
  }));
}

const RUNTIME_EVIDENCE = sql`case r.source when 'runtime' then 'loaded by the running service' when 'stack' then 'seen in a production stack trace' else 'instrumented at runtime' end || case when r.version <> '' then ' (version ' || r.version || ')' else '' end`;

/** Marks vulnerability findings reachable once their package shows up at runtime. */
export async function refreshReachability(ctx: Ctx): Promise<number> {
  const res = await ctx.db.execute(sql`
    update appsec_findings f set reachable = true, reachable_evidence = ${RUNTIME_EVIDENCE}
    from appsec_runtime_packages r
    where f.kind = 'vulnerability' and f.reachable = false and f.status <> 'fixed'
      and r.service = f.service and r.ecosystem = f.ecosystem and r.name = f.package_name
      and coalesce((f.details->>'dev')::boolean, false) = false
    returning f.id`);
  return rows(res).length;
}
