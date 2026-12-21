// Registries of the cloud map: resource sources (what exists and how it connects) and overlay
// sources (cost, security and health values per resource). Other areas plug in here; see
// docs/cloud-map.md for the bindings.
import type { Ctx } from '../../engine/context';
import type { CloudResource, HealthValue, ResourceGraph, SecurityFinding } from '../../shared/cloudmap';

export interface CollectOptions {
  now: number;
  signal: AbortSignal;
  /** A manual collection ("Collect now"): skip any cache the source keeps between runs. */
  force: boolean;
}

/**
 * A source of resources and relations. `collect` returns everything the source currently sees
 * (not a delta): resources it stops returning are deleted, unless the source throws, in which case
 * its resources are kept as they were.
 */
export interface ResourceSource {
  id: string;
  label: string;
  /**
   * When two sources report the same resource (same id or a shared alias), the lower priority
   * wins per field. Built-ins: fixtures 10, cloud inventories 20, Kubernetes 30, databases 40,
   * hosts 50, APM 60.
   */
  priority: number;
  /** Abort after this long (default 60 s). */
  timeoutMs?: number;
  /**
   * Resources inferred from telemetry (traces): they come and go with traffic, so resources that
   * only derived sources report produce no change events.
   */
  derived?: boolean;
  collect(ctx: Ctx, opts: CollectOptions): Promise<ResourceGraph>;
}

export interface OverlayOptions {
  now: number;
}

/** Monthly cost per resource; return keys may be resource ids or aliases (ARNs, native ids, names). */
export interface CostOverlaySource {
  id: string;
  label: string;
  costs(ctx: Ctx, resources: CloudResource[], opts: OverlayOptions): Promise<Map<string, { monthly: number; currency: string }>>;
}

/** Security findings per resource; keys may be resource ids or aliases. */
export interface SecurityOverlaySource {
  id: string;
  label: string;
  findings(ctx: Ctx, resources: CloudResource[], opts: OverlayOptions): Promise<Map<string, SecurityFinding[]>>;
}

/** Health per resource (the worst status of all health sources wins); keys may be ids or aliases. */
export interface HealthOverlaySource {
  id: string;
  label: string;
  health(ctx: Ctx, resources: CloudResource[], opts: OverlayOptions): Promise<Map<string, HealthValue>>;
}

const resourceSources = new Map<string, ResourceSource>();
const costSources = new Map<string, CostOverlaySource>();
const securitySources = new Map<string, SecurityOverlaySource>();
const healthSources = new Map<string, HealthOverlaySource>();

const register =
  <T extends { id: string }>(registry: Map<string, T>) =>
  (source: T): (() => void) => {
    if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(source.id)) throw new Error(`Invalid cloud map source id "${source.id}"`);
    registry.set(source.id, source);
    return () => {
      if (registry.get(source.id) === source) registry.delete(source.id);
    };
  };

/** Adds (or replaces) a resource source; returns a function that removes it. */
export const registerResourceSource = register(resourceSources);
export const registerCostOverlaySource = register(costSources);
export const registerSecurityOverlaySource = register(securitySources);
export const registerHealthOverlaySource = register(healthSources);

const byPriority = (a: ResourceSource, b: ResourceSource) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const listResourceSources = (): ResourceSource[] => [...resourceSources.values()].sort(byPriority);
export const listCostOverlaySources = (): CostOverlaySource[] => [...costSources.values()];
export const listSecurityOverlaySources = (): SecurityOverlaySource[] => [...securitySources.values()];
export const listHealthOverlaySources = (): HealthOverlaySource[] => [...healthSources.values()];
