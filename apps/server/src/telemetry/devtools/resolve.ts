// Maps repositories, provider names and environments onto Opsvorn's telemetry services and envs.
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { Ctx } from '../../engine/context';
import type { DevtoolsIntegrationConfig } from '../../shared/devtools';
import type { IngestSource } from './integrations';
import { repoKey } from './repo';
import { globMatch, mapEnv } from './util';

interface KnownServices {
  /** Lowercased name → service name. */
  byName: Map<string, string>;
  /** Repository key → services whose definition names that repository. */
  byRepo: Map<string, string[]>;
  loadedAt: number;
}

const CACHE_MS = 60_000;
const cache = new WeakMap<Ctx, KnownServices>();

export async function knownServices(ctx: Ctx, now = Date.now()): Promise<KnownServices> {
  const hit = cache.get(ctx);
  if (hit && now - hit.loadedAt < CACHE_MS) return hit;
  const found = rows<{ service: string; repo_url: string | null }>(
    await ctx.db.execute(sql`
      select service, repo_url from service_definitions
      union all select distinct service, null from apm_services where service not like 'ci:%'
      union all select distinct service, null from devtools_deployments where service is not null`),
  );
  const byName = new Map<string, string>();
  const byRepo = new Map<string, string[]>();
  for (const r of found) {
    if (!r.service) continue;
    if (!byName.has(r.service.toLowerCase())) byName.set(r.service.toLowerCase(), r.service);
    const key = r.repo_url ? repoKey(r.repo_url) : null;
    if (key) byRepo.set(key, [...new Set([...(byRepo.get(key) ?? []), r.service])]);
  }
  const value = { byName, byRepo, loadedAt: now };
  cache.set(ctx, value);
  return value;
}

export function invalidateKnownServices(ctx: Ctx): void {
  cache.delete(ctx);
}

/** Makes a service first seen on a new deployment resolvable by name before the cache expires. */
export function rememberService(ctx: Ctx, service: string): void {
  const hit = cache.get(ctx);
  if (hit && !hit.byName.has(service.toLowerCase())) hit.byName.set(service.toLowerCase(), service);
}

function nameVariants(name: string): string[] {
  const n = name.trim().toLowerCase();
  return [...new Set([n, n.replace(/_/g, '-'), n.replace(/-/g, '_'), n.replace(/[-_.]/g, '')])];
}

export interface ServiceInput {
  /** Explicit service named by the sender. */
  service?: string | null;
  repo?: string | null;
  /** Other names that may identify the service (Argo CD application, environment, flag project…). */
  hints?: string[];
}

/**
 * Service of a record: the explicit one, then the integration's rules, then the service whose
 * definition names the repository, then the integration's default, then a known service named
 * like a hint or the repository.
 */
export async function resolveService(ctx: Ctx, source: IngestSource, input: ServiceInput): Promise<string | null> {
  const explicit = input.service?.trim();
  if (explicit) return explicit.slice(0, 200);
  const repo = input.repo ?? null;
  const hints = (input.hints ?? []).map((h) => h.trim()).filter(Boolean);
  for (const rule of source.config.services) {
    if (repo && globMatch(rule.match, repo)) return rule.service;
    if (hints.some((h) => globMatch(rule.match, h))) return rule.service;
  }
  const known = await knownServices(ctx);
  if (repo) {
    const defined = known.byRepo.get(repo);
    if (defined?.length === 1) return defined[0]!;
  }
  if (source.config.defaultService) return source.config.defaultService;
  const candidates = [...hints, ...(repo ? [repo.split('/').pop()!] : [])];
  for (const c of candidates) {
    for (const v of nameVariants(c)) {
      const match = known.byName.get(v);
      if (match) return match;
    }
  }
  return null;
}

/** Opsvorn env of a provider environment name (rules, then the fallback name, then the name itself). */
export function resolveEnv(config: DevtoolsIntegrationConfig, name: string | null | undefined, fallback?: string | null): string {
  const n = name?.trim();
  const f = fallback?.trim();
  if (n) {
    const mapped = mapEnv(config.envRules, n);
    if (mapped) return mapped;
  }
  if (f) {
    const mapped = mapEnv(config.envRules, f);
    if (mapped) return mapped;
  }
  if (n) return n.toLowerCase().slice(0, 100);
  return config.defaultEnv ?? 'none';
}
