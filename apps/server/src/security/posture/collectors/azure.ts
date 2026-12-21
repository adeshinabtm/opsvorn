// Azure collector: Azure Resource Manager REST APIs through the posture HTTP transport, normalized to
// the shapes in baselines.ts. Read-only.
import type { HttpTransport } from '../cloudapi';
import {
  Collection,
  JsonClient,
  arrOf,
  isWorld,
  lastSegment,
  mapLimit,
  markUnknown,
  normalizeProtocol,
  obj,
  portRange,
  strArr,
  worldOpenPorts,
  type CollectResult,
  type NormalizedIngress,
} from './common';

export interface AzureCollectOptions {
  subscriptionId: string;
  signal?: AbortSignal;
}

const ARM = 'https://management.azure.com';
const V = {
  subscription: '2022-12-01',
  pricing: '2024-01-01',
  diagnostics: '2021-05-01-preview',
  authorization: '2022-04-01',
  storage: '2023-01-01',
  network: '2023-09-01',
  sql: '2021-11-01',
  keyvault: '2023-07-01',
  compute: '2023-09-01',
  disks: '2023-04-02',
};

/** Defender for Cloud plans reported on the subscription. */
export const DEFENDER_PLANS = ['VirtualMachines', 'SqlServers', 'StorageAccounts', 'Containers', 'KeyVaults', 'Arm'];

const tagsOf = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(obj(v)).map(([k, x]) => [k, String(x)]));
const props = (r: Record<string, unknown>) => obj(r.properties);

function scopeLevel(scope: string): string {
  const s = scope.toLowerCase();
  if (s === '/' || s.startsWith('/providers/microsoft.management/managementgroups/')) return s === '/' ? 'root' : 'managementGroup';
  if (/^\/subscriptions\/[^/]+\/?$/.test(s)) return 'subscription';
  if (/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/?$/.test(s)) return 'resourceGroup';
  return 'resource';
}

const ABOVE_RG = new Set(['root', 'managementGroup', 'subscription']);

interface NsgRule {
  name: string;
  priority: number;
  access: string;
  protocol: string;
  sources: string[];
  ranges: Array<[number, number]>;
}

function nsgRules(nsg: Record<string, unknown>): NsgRule[] {
  return arrOf(props(nsg).securityRules)
    .map((r) => ({ name: String(r.name ?? ''), p: props(r) }))
    .filter(({ p }) => String(p.direction ?? 'Inbound') === 'Inbound')
    .map(({ name, p }) => ({
      name,
      priority: Number(p.priority ?? 4096),
      access: String(p.access ?? 'Allow'),
      protocol: normalizeProtocol(p.protocol),
      sources: [...strArr(p.sourceAddressPrefix), ...strArr(p.sourceAddressPrefixes)].filter(Boolean),
      ranges: [...strArr(p.destinationPortRange), ...strArr(p.destinationPortRanges)].filter(Boolean).map(portRange),
    }))
    .sort((a, b) => a.priority - b.priority);
}

/** Allow rules that actually take effect: a higher-priority Deny covering the same traffic shadows them. */
export function effectiveIngress(rules: NsgRule[]): NormalizedIngress[] {
  const out: NormalizedIngress[] = [];
  const denies = rules.filter((r) => r.access === 'Deny');
  for (const r of rules) {
    if (r.access !== 'Allow') continue;
    for (const source of r.sources.length ? r.sources : ['*']) {
      for (const [fromPort, toPort] of r.ranges.length ? r.ranges : [[0, 65535] as [number, number]]) {
        const shadowed = denies.some(
          (d) =>
            d.priority < r.priority &&
            (d.protocol === 'all' || d.protocol === r.protocol) &&
            d.sources.some((s) => s === '*' || s === source || (isWorld(s) && isWorld(source))) &&
            d.ranges.some(([f, t]) => f <= fromPort && t >= toPort),
        );
        if (!shadowed) out.push({ name: r.name, priority: r.priority, protocol: r.protocol, fromPort, toPort, source, world: isWorld(source) });
      }
    }
  }
  return out;
}

export async function collectAzure(transport: HttpTransport, opts: AzureCollectOptions): Promise<CollectResult> {
  const api = new JsonClient(transport, opts.signal);
  const col = new Collection(opts.signal);
  const subId = opts.subscriptionId;
  if (!subId) throw new Error('no Azure subscription configured (set config.subscriptionId or the account external id)');
  const sub = `${ARM}/subscriptions/${encodeURIComponent(subId)}`;
  const list = (provider: string, version: string) => api.armPages(`${sub}/providers/${provider}?api-version=${version}`);

  // The subscription must be readable; everything else is collected best-effort.
  const subscription = await api.get(`${sub}?api-version=${V.subscription}`);

  // ---------------------------------------------------------------- RBAC
  const definitions = await col.section('authorization:role-definitions', () => list('Microsoft.Authorization/roleDefinitions', V.authorization), {
    types: ['azure.rbac.role', 'azure.rbac.principal'],
  });
  const assignments = await col.section('authorization:role-assignments', () => list('Microsoft.Authorization/roleAssignments', V.authorization), {
    types: ['azure.rbac.principal'],
  });
  const roleName = new Map<string, string>();
  for (const d of definitions ?? []) roleName.set(lastSegment(d.id).toLowerCase(), String(props(d).roleName ?? lastSegment(d.id)));

  const principals = new Map<string, { type: string; roles: Array<{ name: string; scope: string; scopeLevel: string }> }>();
  let owners = 0;
  for (const a of assignments ?? []) {
    const p = props(a);
    const id = String(p.principalId ?? '');
    const scope = String(p.scope ?? '');
    const name = roleName.get(lastSegment(p.roleDefinitionId).toLowerCase()) ?? lastSegment(p.roleDefinitionId);
    const level = scopeLevel(scope);
    if (name === 'Owner' && ABOVE_RG.has(level)) owners++;
    const entry = principals.get(id) ?? { type: String(p.principalType ?? 'Unknown'), roles: [] };
    entry.roles.push({ name, scope, scopeLevel: level });
    principals.set(id, entry);
  }
  if (definitions && assignments) {
    for (const [principalId, { type, roles }] of principals) {
      const has = (role: string) => roles.some((r) => r.name === role && ABOVE_RG.has(r.scopeLevel));
      col.add({
        resourceId: `${sub}/providers/Microsoft.Authorization/principals/${principalId}`.replace(ARM, ''),
        type: 'azure.rbac.principal',
        name: principalId,
        region: null,
        tags: {},
        relationships: [],
        config: {
          principalId,
          principalType: type,
          roles,
          owner: has('Owner'),
          userAccessAdmin: has('User Access Administrator'),
          contributor: has('Contributor'),
        },
      });
    }
  }
  for (const d of definitions ?? []) {
    const p = props(d);
    if (p.type !== 'CustomRole') continue;
    const perms = arrOf(p.permissions);
    const actions = perms.flatMap((x) => strArr(x.actions));
    const scopes = strArr(p.assignableScopes);
    col.add({
      resourceId: String(d.id),
      type: 'azure.rbac.role',
      name: String(p.roleName ?? lastSegment(d.id)),
      region: null,
      tags: {},
      relationships: [],
      config: {
        roleType: 'CustomRole',
        actions,
        notActions: perms.flatMap((x) => strArr(x.notActions)),
        assignableScopes: scopes,
        subscriptionAdmin: actions.includes('*') && scopes.some((s) => ABOVE_RG.has(scopeLevel(s))),
      },
    });
  }

  // ---------------------------------------------------------------- subscription
  const pricings = await col.section('security:pricings', () => list('Microsoft.Security/pricings', V.pricing));
  const diagnostics = await col.section('insights:diagnostic-settings', () => list('Microsoft.Insights/diagnosticSettings', V.diagnostics));
  const defender: Record<string, string> = {};
  for (const plan of DEFENDER_PLANS) defender[plan] = 'Free';
  for (const pr of pricings ?? []) defender[String(pr.name)] = String(props(pr).pricingTier ?? 'Free');
  const categories = [
    ...new Set(
      (diagnostics ?? []).flatMap((d) =>
        arrOf(props(d).logs)
          .filter((l) => l.enabled === true)
          .map((l) => String(l.category ?? l.categoryGroup ?? '')),
      ),
    ),
  ].filter(Boolean);
  const subRes = col.add({
    resourceId: `/subscriptions/${subId}`,
    type: 'azure.subscription',
    name: String(subscription.displayName ?? subId),
    region: null,
    tags: tagsOf(subscription.tags),
    relationships: [],
    config: {
      subscriptionId: subId,
      state: subscription.state ? String(subscription.state) : null,
      defender,
      activityLogDiagnostics: categories.length > 0,
      activityLogCategories: categories.includes('allLogs') ? ['Administrative', 'Security', 'Policy', 'Alert', 'ServiceHealth', 'Recommendation', 'Autoscale', 'ResourceHealth'] : categories,
      owners,
    },
  });
  if (!pricings) markUnknown(subRes, 'defender');
  if (!diagnostics) markUnknown(subRes, 'activityLogDiagnostics', 'activityLogCategories');
  if (!assignments || !definitions) markUnknown(subRes, 'owners');

  // ---------------------------------------------------------------- storage
  await col.section(
    'storage:accounts',
    async () => {
      for (const s of await list('Microsoft.Storage/storageAccounts', V.storage)) {
        const p = props(s);
        const enc = obj(p.encryption);
        col.add({
          resourceId: String(s.id),
          type: 'azure.storage.account',
          name: String(s.name),
          region: s.location ? String(s.location) : null,
          tags: tagsOf(s.tags),
          relationships: [],
          config: {
            kind: String(s.kind ?? 'StorageV2'),
            httpsOnly: p.supportsHttpsTrafficOnly !== false,
            minTlsVersion: String(p.minimumTlsVersion ?? 'TLS1_0'),
            // Absent means allowed on accounts created before the secure default.
            allowBlobPublicAccess: p.allowBlobPublicAccess !== false,
            publicNetworkAccess: String(p.publicNetworkAccess ?? 'Enabled'),
            networkDefaultAction: String(obj(p.networkAcls).defaultAction ?? 'Allow'),
            infrastructureEncryption: enc.requireInfrastructureEncryption === true,
            cmek: String(enc.keySource ?? '').toLowerCase() === 'microsoft.keyvault',
            allowSharedKeyAccess: p.allowSharedKeyAccess !== false,
          },
        });
      }
    },
    { types: ['azure.storage.account'] },
  );

  // ---------------------------------------------------------------- network
  const nicPublic = new Map<string, boolean>();
  const nicNsg = new Map<string, string>();
  const nics = await col.section('network:interfaces', () => list('Microsoft.Network/networkInterfaces', V.network));
  for (const n of nics ?? []) {
    const p = props(n);
    const id = String(n.id).toLowerCase();
    nicPublic.set(id, arrOf(p.ipConfigurations).some((c) => !!obj(props(c).publicIPAddress).id));
    if (obj(p.networkSecurityGroup).id) nicNsg.set(id, String(obj(p.networkSecurityGroup).id).toLowerCase());
  }
  const nsgIngress = new Map<string, NormalizedIngress[]>();
  let nsgFailed = false;
  await col.section(
    'network:nsgs',
    async () => {
      for (const g of await list('Microsoft.Network/networkSecurityGroups', V.network)) {
        const p = props(g);
        const ingress = effectiveIngress(nsgRules(g));
        nsgIngress.set(String(g.id).toLowerCase(), ingress);
        col.add({
          resourceId: String(g.id),
          type: 'azure.network.nsg',
          name: String(g.name),
          region: g.location ? String(g.location) : null,
          tags: tagsOf(g.tags),
          relationships: [],
          config: { ingress, subnets: arrOf(p.subnets).length, interfaces: arrOf(p.networkInterfaces).length },
        });
      }
    },
    { types: ['azure.network.nsg'], onFail: () => (nsgFailed = true) },
  );

  // ---------------------------------------------------------------- SQL
  await col.section(
    'sql:servers',
    async () => {
      const servers = await list('Microsoft.Sql/servers', V.sql);
      await mapLimit(servers, 4, async (s) => {
        const id = String(s.id);
        const p = props(s);
        const q = `?api-version=${V.sql}`;
        const [fw, auditing, admins, dbs] = await Promise.all([
          api.armPages(`${ARM}${id}/firewallRules${q}`),
          api.optional(`${ARM}${id}/auditingSettings/default${q}`),
          api.armPages(`${ARM}${id}/administrators${q}`),
          api.armPages(`${ARM}${id}/databases${q}`),
        ]);
        const userDbs = dbs.filter((d) => String(d.name).toLowerCase() !== 'master');
        const tde = await mapLimit(userDbs, 4, async (d) => {
          const t = await api.optional(`${ARM}${String(d.id)}/transparentDataEncryption/current${q}`);
          return String(props(t ?? {}).state ?? 'Disabled') === 'Enabled';
        });
        const publicNetworkAccess = String(p.publicNetworkAccess ?? 'Enabled');
        const firewall = fw.map((r) => {
          const fp = props(r);
          const start = String(fp.startIpAddress ?? '');
          const end = String(fp.endIpAddress ?? '');
          return { name: String(r.name), start, end, world: start === '0.0.0.0' && end === '255.255.255.255', azureServices: start === '0.0.0.0' && end === '0.0.0.0' };
        });
        const audit = props(auditing ?? {});
        col.add({
          resourceId: id,
          type: 'azure.sql.server',
          name: String(s.name),
          region: s.location ? String(s.location) : null,
          tags: tagsOf(s.tags),
          relationships: [],
          config: {
            version: String(p.version ?? '12.0'),
            publicNetworkAccess,
            minimalTlsVersion: String(p.minimalTlsVersion ?? 'None'),
            firewall,
            worldFirewall: publicNetworkAccess !== 'Disabled' && firewall.some((f) => f.world),
            auditing: audit.state === 'Enabled',
            auditRetentionDays: Number(audit.retentionDays ?? 0),
            adAdmin: admins.some((a) => props(a).administratorType === 'ActiveDirectory') || obj(p.administrators).administratorType === 'ActiveDirectory',
            tdeAllDatabases: tde.every(Boolean),
            databases: userDbs.length,
          },
        });
      });
    },
    { types: ['azure.sql.server'] },
  );

  // ---------------------------------------------------------------- key vaults
  await col.section(
    'keyvault:vaults',
    async () => {
      for (const v of await list('Microsoft.KeyVault/vaults', V.keyvault)) {
        const p = props(v);
        col.add({
          resourceId: String(v.id),
          type: 'azure.keyvault.vault',
          name: String(v.name),
          region: v.location ? String(v.location) : null,
          tags: tagsOf(v.tags),
          relationships: [],
          config: {
            softDelete: p.enableSoftDelete !== false,
            purgeProtection: p.enablePurgeProtection === true,
            rbacAuthorization: p.enableRbacAuthorization === true,
            publicNetworkAccess: String(p.publicNetworkAccess ?? 'Enabled'),
            networkDefaultAction: String(obj(p.networkAcls).defaultAction ?? 'Allow'),
          },
        });
      }
    },
    { types: ['azure.keyvault.vault'] },
  );

  // ---------------------------------------------------------------- compute
  await col.section(
    'compute:vms',
    async () => {
      for (const vm of await list('Microsoft.Compute/virtualMachines', V.compute)) {
        const p = props(vm);
        const os = obj(obj(p.storageProfile).osDisk);
        const osType = String(os.osType ?? (obj(p.osProfile).windowsConfiguration ? 'Windows' : 'Linux'));
        const nicIds = arrOf(obj(p.networkProfile).networkInterfaces).map((n) => String(n.id).toLowerCase());
        const publicIp = nicIds.some((n) => nicPublic.get(n) === true);
        const ingress = nicIds.flatMap((n) => nsgIngress.get(nicNsg.get(n) ?? '') ?? []);
        const identityType = String(obj(vm.identity).type ?? 'None');
        const r = col.add({
          resourceId: String(vm.id),
          type: 'azure.compute.vm',
          name: String(vm.name),
          region: vm.location ? String(vm.location) : null,
          tags: tagsOf(vm.tags),
          relationships: nicIds.map((n) => ({ type: 'uses-interface', target: n })),
          config: {
            osType,
            vmSize: String(obj(p.hardwareProfile).vmSize ?? ''),
            publicIp,
            passwordAuthentication: osType === 'Linux' ? obj(obj(p.osProfile).linuxConfiguration).disablePasswordAuthentication !== true : true,
            managedDisks: !!obj(os.managedDisk).id || !os.vhd,
            encryptionAtHost: obj(p.securityProfile).encryptionAtHost === true,
            identity: identityType !== 'None',
            exposure: { internet: publicIp && ingress.some((x) => x.world), openPorts: publicIp ? worldOpenPorts(ingress) : [] },
          },
        });
        if (!nics) markUnknown(r, 'publicIp', 'exposure');
        else if (nsgFailed) markUnknown(r, 'exposure');
      }
    },
    { types: ['azure.compute.vm'] },
  );
  await col.section(
    'compute:disks',
    async () => {
      for (const d of await list('Microsoft.Compute/disks', V.disks)) {
        const p = props(d);
        col.add({
          resourceId: String(d.id),
          type: 'azure.compute.disk',
          name: String(d.name),
          region: d.location ? String(d.location) : null,
          tags: tagsOf(d.tags),
          relationships: d.managedBy ? [{ type: 'attached-to', target: String(d.managedBy) }] : [],
          config: {
            sizeGb: Number(p.diskSizeGB ?? 0),
            encryptionType: String(obj(p.encryption).type ?? 'EncryptionAtRestWithPlatformKey'),
            attached: !!d.managedBy || p.diskState === 'Attached',
            networkAccessPolicy: String(p.networkAccessPolicy ?? 'AllowAll'),
            publicNetworkAccess: String(p.publicNetworkAccess ?? 'Enabled'),
          },
        });
      }
    },
    { types: ['azure.compute.disk'] },
  );

  return col.result(subId);
}
