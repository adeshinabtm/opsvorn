// Azure Resource Manager ids ("/subscriptions/<sub>/resourceGroups/<rg>/providers/<ns>/<type>/<name>…")
// → subscription, resource group, provider, type and name. Diagnostic logs often upper-case the
// whole id, so everything is lower-cased (ARM ids are case-insensitive).

export interface AzureResourceRef {
  /** The id, lower-cased. */
  id: string;
  subscriptionId: string | null;
  resourceGroup: string | null;
  /** Resource provider namespace, e.g. "microsoft.web". */
  provider: string | null;
  /** Full resource type, e.g. "microsoft.sql/servers/databases". */
  type: string | null;
  /** Name of the resource itself (the last name segment), e.g. "orders". */
  name: string | null;
  /** Name of the parent resource for nested types, e.g. the SQL server of a database. */
  parent: string | null;
}

const cache = new Map<string, AzureResourceRef | null>();
const CACHE_MAX = 5000;

/** Parses an ARM resource id; null when it isn't one. */
export function parseResourceId(raw: unknown): AzureResourceRef | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  if (!key.startsWith('/')) return null;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const ref = parse(key);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, ref);
  return ref;
}

function parse(raw: string): AzureResourceRef | null {
  const id = raw.toLowerCase().replace(/\/+$/, '');
  const parts = id.split('/').filter(Boolean);
  if (parts[0] !== 'subscriptions' || !parts[1]) return null;
  const ref: AzureResourceRef = { id, subscriptionId: parts[1], resourceGroup: null, provider: null, type: null, name: null, parent: null };
  let i = 2;
  if (parts[i] === 'resourcegroups' && parts[i + 1]) {
    ref.resourceGroup = parts[i + 1]!;
    i += 2;
  }
  // The first provider segment names the resource; later ones are extension resources
  // (diagnostic settings, alerts…) attached to it.
  if (parts[i] === 'providers' && parts[i + 1]) {
    const ns = parts[i + 1]!;
    const rest: string[] = [];
    for (let j = i + 2; j < parts.length && parts[j] !== 'providers'; j++) rest.push(parts[j]!);
    const types: string[] = [];
    const names: string[] = [];
    for (let j = 0; j < rest.length; j += 2) {
      types.push(rest[j]!);
      if (rest[j + 1] !== undefined) names.push(rest[j + 1]!);
    }
    ref.provider = ns;
    if (types.length) ref.type = `${ns}/${types.join('/')}`;
    if (names.length) {
      ref.name = names[names.length - 1]!;
      if (names.length > 1) ref.parent = names[names.length - 2]!;
    }
  } else if (ref.resourceGroup) {
    ref.type = 'microsoft.resources/resourcegroups';
    ref.name = ref.resourceGroup;
  } else {
    ref.type = 'microsoft.resources/subscriptions';
  }
  return ref;
}

/** Tags of a resource (`subscription_id`, `resource_group`, `resource_provider`, `resource_type`, `resource_name`). */
export function resourceTags(ref: AzureResourceRef | null, into: Record<string, string> = {}): Record<string, string> {
  if (!ref) return into;
  if (ref.subscriptionId) into.subscription_id = ref.subscriptionId;
  if (ref.resourceGroup) into.resource_group = ref.resourceGroup;
  if (ref.provider) into.resource_provider = ref.provider;
  if (ref.type) into.resource_type = ref.type;
  if (ref.name) into.resource_name = ref.name;
  if (ref.parent) into.resource_parent = ref.parent;
  return into;
}

/** "microsoft.compute/virtualmachines" → "virtualmachines"; the last type segment. */
export const typeLeaf = (type: string | null | undefined) => (type ? type.slice(type.lastIndexOf('/') + 1) : '');
