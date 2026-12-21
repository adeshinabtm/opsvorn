// The "acme-corp" Azure subscription: corporate IT workloads. Mostly clean, with a world-open legacy SQL
// server, a publicly readable backup storage account, an SSH jumpbox open to the internet and a service
// principal holding Owner.

import { hexId, type FakeAzureModel } from '../fake';

export const AZURE_FIXTURE_SUBSCRIPTION = '8f2c1d3e-5a6b-4c7d-9e0f-1a2b3c4d5e6f';
const SUB = `/subscriptions/${AZURE_FIXTURE_SUBSCRIPTION}`;
const LOCATION = 'eastus';

const uuid = (seed: string) => {
  const h = hexId(`azure:${seed}`, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const rid = (rg: string, type: string, name: string) => `${SUB}/resourceGroups/${rg}/providers/${type}/${name}`;
const roleDefId = (guid: string) => `${SUB}/providers/Microsoft.Authorization/roleDefinitions/${guid}`;

const ROLES = {
  Owner: '8e3af657-a8ff-443c-a75c-2fe8c4bcb635',
  Contributor: 'b24988ac-6180-42a0-ab88-20f7382dd24c',
  Reader: 'acdd72a7-3371-48ef-9e0e-8b6f4d8f7a6f',
  'User Access Administrator': '18d7d88d-d35e-4fb5-a5c3-7773c20a72d9',
  'Network Operator': uuid('role:acme-network-operator'),
} as const;

const PRINCIPALS = {
  ana: { id: uuid('user:ana.kowalski'), type: 'User' },
  marcus: { id: uuid('user:marcus.hale'), type: 'User' },
  terraform: { id: uuid('sp:sp-terraform'), type: 'ServicePrincipal' },
  platform: { id: uuid('group:platform-engineers'), type: 'Group' },
  auditors: { id: uuid('group:security-auditors'), type: 'Group' },
  netops: { id: uuid('group:netops'), type: 'Group' },
  appTeam: { id: uuid('group:corp-apps'), type: 'Group' },
  appIdentity: { id: uuid('mi:vm-app'), type: 'ServicePrincipal' },
  backupIdentity: { id: uuid('mi:backup-vault'), type: 'ServicePrincipal' },
} as const;

const TAGS = { env: 'production', 'cost-center': 'corp-it' };

export function azureFixture(): FakeAzureModel {
  const builtIn = (name: keyof typeof ROLES, actions: string[], notActions: string[] = []) => ({
    id: roleDefId(ROLES[name]),
    name: ROLES[name],
    type: 'Microsoft.Authorization/roleDefinitions',
    properties: { roleName: name, type: 'BuiltInRole', description: `${name} built-in role`, assignableScopes: ['/'], permissions: [{ actions, notActions, dataActions: [], notDataActions: [] }] },
  });
  const assign = (role: keyof typeof ROLES, who: keyof typeof PRINCIPALS, scope: string) => ({
    id: `${scope === '/' ? '' : scope}/providers/Microsoft.Authorization/roleAssignments/${uuid(`ra:${role}:${who}:${scope}`)}`,
    name: uuid(`ra:${role}:${who}:${scope}`),
    type: 'Microsoft.Authorization/roleAssignments',
    properties: { roleDefinitionId: roleDefId(ROLES[role]), principalId: PRINCIPALS[who].id, principalType: PRINCIPALS[who].type, scope, createdOn: '2023-03-14T10:22:41Z' },
  });
  const rg = (name: string) => `${SUB}/resourceGroups/${name}`;

  const storage = (name: string, group: string, tags: Record<string, string>, overrides: Record<string, unknown> = {}) => ({
    id: rid(group, 'Microsoft.Storage/storageAccounts', name),
    name,
    type: 'Microsoft.Storage/storageAccounts',
    kind: 'StorageV2',
    location: LOCATION,
    sku: { name: 'Standard_ZRS', tier: 'Standard' },
    tags: { ...TAGS, ...tags },
    properties: {
      supportsHttpsTrafficOnly: true,
      minimumTlsVersion: 'TLS1_2',
      allowBlobPublicAccess: false,
      publicNetworkAccess: 'Disabled',
      networkAcls: { bypass: 'AzureServices', defaultAction: 'Deny', ipRules: [], virtualNetworkRules: [] },
      encryption: {
        requireInfrastructureEncryption: true,
        keySource: 'Microsoft.Keyvault',
        keyvaultproperties: { keyname: `${name}-cmk`, keyvaulturi: 'https://kv-acme-prod.vault.azure.net/' },
        services: { blob: { enabled: true, keyType: 'Account' }, file: { enabled: true, keyType: 'Account' } },
      },
      allowSharedKeyAccess: false,
      accessTier: 'Hot',
      provisioningState: 'Succeeded',
      ...overrides,
    },
  });

  const nic = (name: string, group: string, nsg: string, ip: string, publicIp?: string) => ({
    id: rid(group, 'Microsoft.Network/networkInterfaces', name),
    name,
    type: 'Microsoft.Network/networkInterfaces',
    location: LOCATION,
    tags: TAGS,
    properties: {
      ipConfigurations: [
        {
          name: 'ipconfig1',
          properties: {
            privateIPAddress: ip,
            privateIPAllocationMethod: 'Dynamic',
            subnet: { id: `${rid('rg-core-network', 'Microsoft.Network/virtualNetworks', 'vnet-corp')}/subnets/${publicIp ? 'snet-mgmt' : 'snet-app'}` },
            ...(publicIp ? { publicIPAddress: { id: rid(group, 'Microsoft.Network/publicIPAddresses', publicIp) } } : {}),
          },
        },
      ],
      networkSecurityGroup: { id: rid('rg-core-network', 'Microsoft.Network/networkSecurityGroups', nsg) },
      virtualMachine: { id: rid(group, 'Microsoft.Compute/virtualMachines', name.replace(/^nic-/, 'vm-')) },
    },
  });

  const rule = (name: string, priority: number, protocol: string, source: string, port: string) => ({
    name,
    properties: { direction: 'Inbound', priority, access: 'Allow', protocol, sourceAddressPrefix: source, sourcePortRange: '*', destinationAddressPrefix: '*', destinationPortRange: port },
  });
  const nsg = (name: string, rules: unknown[], attach: { subnets?: string[]; nics?: string[] }) => ({
    id: rid('rg-core-network', 'Microsoft.Network/networkSecurityGroups', name),
    name,
    type: 'Microsoft.Network/networkSecurityGroups',
    location: LOCATION,
    tags: TAGS,
    properties: {
      securityRules: rules,
      defaultSecurityRules: [
        { name: 'AllowVnetInBound', properties: { direction: 'Inbound', priority: 65000, access: 'Allow', protocol: '*', sourceAddressPrefix: 'VirtualNetwork', destinationPortRange: '*' } },
        { name: 'AllowAzureLoadBalancerInBound', properties: { direction: 'Inbound', priority: 65001, access: 'Allow', protocol: '*', sourceAddressPrefix: 'AzureLoadBalancer', destinationPortRange: '*' } },
        { name: 'DenyAllInBound', properties: { direction: 'Inbound', priority: 65500, access: 'Deny', protocol: '*', sourceAddressPrefix: '*', destinationPortRange: '*' } },
      ],
      subnets: (attach.subnets ?? []).map((s) => ({ id: `${rid('rg-core-network', 'Microsoft.Network/virtualNetworks', 'vnet-corp')}/subnets/${s}` })),
      networkInterfaces: (attach.nics ?? []).map((n) => ({ id: rid(n === 'nic-jumpbox' ? 'rg-mgmt' : 'rg-app-prod', 'Microsoft.Network/networkInterfaces', n) })),
    },
  });

  const vault = (name: string, group: string, overrides: Record<string, unknown> = {}) => ({
    id: rid(group, 'Microsoft.KeyVault/vaults', name),
    name,
    type: 'Microsoft.KeyVault/vaults',
    location: LOCATION,
    tags: TAGS,
    properties: {
      tenantId: '72f988bf-0000-4000-8000-2d7cd011db47',
      sku: { family: 'A', name: 'premium' },
      vaultUri: `https://${name}.vault.azure.net/`,
      enableSoftDelete: true,
      softDeleteRetentionInDays: 90,
      enablePurgeProtection: true,
      enableRbacAuthorization: true,
      publicNetworkAccess: 'Disabled',
      networkAcls: { bypass: 'AzureServices', defaultAction: 'Deny', ipRules: [], virtualNetworkRules: [] },
      ...overrides,
    },
  });

  const vm = (name: string, group: string, size: string, tags: Record<string, string>, overrides: Record<string, unknown> = {}) => ({
    id: rid(group, 'Microsoft.Compute/virtualMachines', name),
    name,
    type: 'Microsoft.Compute/virtualMachines',
    location: LOCATION,
    tags: { ...TAGS, ...tags },
    identity: { type: 'SystemAssigned', principalId: uuid(`mi:${name}`), tenantId: '72f988bf-0000-4000-8000-2d7cd011db47' },
    properties: {
      vmId: uuid(`vmid:${name}`),
      hardwareProfile: { vmSize: size },
      storageProfile: {
        imageReference: { publisher: 'Canonical', offer: '0001-com-ubuntu-server-jammy', sku: '22_04-lts-gen2', version: 'latest' },
        osDisk: { osType: 'Linux', name: `${name}-osdisk`, createOption: 'FromImage', managedDisk: { id: rid(group, 'Microsoft.Compute/disks', `${name}-osdisk`), storageAccountType: 'Premium_LRS' } },
      },
      osProfile: { computerName: name, adminUsername: 'azureuser', linuxConfiguration: { disablePasswordAuthentication: true, provisionVMAgent: true } },
      networkProfile: { networkInterfaces: [{ id: rid(group, 'Microsoft.Network/networkInterfaces', name.replace(/^vm-/, 'nic-')) }] },
      securityProfile: { encryptionAtHost: true, securityType: 'TrustedLaunch', uefiSettings: { secureBootEnabled: true, vTpmEnabled: true } },
      provisioningState: 'Succeeded',
      ...overrides,
    },
  });
  const disk = (vmName: string, group: string) => ({
    id: rid(group, 'Microsoft.Compute/disks', `${vmName}-osdisk`),
    name: `${vmName}-osdisk`,
    type: 'Microsoft.Compute/disks',
    location: LOCATION,
    tags: TAGS,
    managedBy: rid(group, 'Microsoft.Compute/virtualMachines', vmName),
    sku: { name: 'Premium_LRS', tier: 'Premium' },
    properties: {
      diskSizeGB: 64,
      diskState: 'Attached',
      osType: 'Linux',
      encryption: { type: 'EncryptionAtRestWithCustomerKey', diskEncryptionSetId: rid('rg-security', 'Microsoft.Compute/diskEncryptionSets', 'des-acme-prod') },
      networkAccessPolicy: 'DenyAll',
      publicNetworkAccess: 'Disabled',
    },
  });

  const appVms = ['vm-app-01', 'vm-app-02', 'vm-app-03', 'vm-app-04'];

  return {
    subscriptionId: AZURE_FIXTURE_SUBSCRIPTION,
    displayName: 'acme-corp',
    tags: { owner: 'corp-it', env: 'production' },
    lists: {
      'Microsoft.Authorization/roleDefinitions': [
        builtIn('Owner', ['*']),
        builtIn('Contributor', ['*'], ['Microsoft.Authorization/*/Delete', 'Microsoft.Authorization/*/Write', 'Microsoft.Authorization/elevateAccess/Action']),
        builtIn('Reader', ['*/read']),
        builtIn('User Access Administrator', ['*/read', 'Microsoft.Authorization/*', 'Microsoft.Support/*']),
        {
          id: roleDefId(ROLES['Network Operator']),
          name: ROLES['Network Operator'],
          type: 'Microsoft.Authorization/roleDefinitions',
          properties: {
            roleName: 'Acme Network Operator',
            type: 'CustomRole',
            description: 'Manage NSG rules and route tables in the core network resource group.',
            assignableScopes: [rg('rg-core-network')],
            permissions: [{ actions: ['Microsoft.Network/networkSecurityGroups/*', 'Microsoft.Network/routeTables/*', 'Microsoft.Network/*/read'], notActions: [], dataActions: [], notDataActions: [] }],
          },
        },
      ],
      'Microsoft.Authorization/roleAssignments': [
        assign('Owner', 'ana', SUB),
        assign('Owner', 'marcus', SUB),
        // Terraform's pipeline identity was given Owner "to unblock" a role assignment it manages.
        assign('Owner', 'terraform', SUB),
        assign('Contributor', 'platform', SUB),
        assign('Reader', 'auditors', SUB),
        assign('Network Operator', 'netops', rg('rg-core-network')),
        assign('Contributor', 'appTeam', rg('rg-app-prod')),
        assign('Reader', 'appIdentity', rg('rg-app-prod')),
        assign('Contributor', 'backupIdentity', rg('rg-backup')),
      ],
      'Microsoft.Security/pricings': ['VirtualMachines', 'SqlServers', 'StorageAccounts', 'Containers', 'KeyVaults', 'Arm'].map((plan) => ({
        id: `${SUB}/providers/Microsoft.Security/pricings/${plan}`,
        name: plan,
        type: 'Microsoft.Security/pricings',
        // AKS was retired from this subscription, and the Containers plan was switched off with it.
        properties: { pricingTier: plan === 'Containers' ? 'Free' : 'Standard', ...(plan === 'VirtualMachines' ? { subPlan: 'P2' } : {}) },
      })),
      'Microsoft.Insights/diagnosticSettings': [
        {
          id: `${SUB}/providers/microsoft.insights/diagnosticSettings/activity-to-sentinel`,
          name: 'activity-to-sentinel',
          type: 'Microsoft.Insights/diagnosticSettings',
          properties: { workspaceId: rid('rg-security', 'Microsoft.OperationalInsights/workspaces', 'law-acme-sentinel'), logs: [{ categoryGroup: 'allLogs', enabled: true }] },
        },
      ],
      'Microsoft.Storage/storageAccounts': [
        // Nightly database dumps land here; a vendor's restore tool was given anonymous blob access.
        storage(
          'acmecorpbackups',
          'rg-backup',
          { team: 'corp-it' },
          { allowBlobPublicAccess: true, publicNetworkAccess: 'Enabled', networkAcls: { bypass: 'AzureServices', defaultAction: 'Allow', ipRules: [], virtualNetworkRules: [] } },
        ),
        storage('acmecorpappdata', 'rg-app-prod', { team: 'corp-apps' }),
        storage('acmecorpdiag', 'rg-security', { team: 'security' }),
        storage('acmecorptfstate', 'rg-platform', { team: 'platform' }),
      ],
      'Microsoft.Network/networkInterfaces': [nic('nic-jumpbox', 'rg-mgmt', 'nsg-jumpbox', '10.20.0.4', 'pip-jumpbox'), ...appVms.map((v, i) => nic(v.replace(/^vm-/, 'nic-'), 'rg-app-prod', 'nsg-app', `10.20.1.${4 + i}`))],
      'Microsoft.Network/networkSecurityGroups': [
        nsg('nsg-jumpbox', [rule('allow-ssh', 300, 'Tcp', '*', '22')], { nics: ['nic-jumpbox'] }),
        nsg('nsg-app', [rule('allow-https-lb', 200, 'Tcp', 'AzureLoadBalancer', '443'), rule('allow-app-vnet', 210, 'Tcp', 'VirtualNetwork', '8080')], { subnets: ['snet-app'], nics: appVms.map((v) => v.replace(/^vm-/, 'nic-')) }),
        nsg('nsg-data', [rule('allow-sql-from-app', 200, 'Tcp', '10.20.1.0/24', '1433')], { subnets: ['snet-data'] }),
      ],
      'Microsoft.KeyVault/vaults': [
        vault('kv-acme-prod', 'rg-security'),
        vault('kv-acme-shared', 'rg-platform'),
        // Created before the purge-protection policy and never revisited.
        vault('kv-acme-legacy', 'rg-legacy', { enablePurgeProtection: false }),
      ],
      'Microsoft.Compute/virtualMachines': [
        vm('vm-jumpbox', 'rg-mgmt', 'Standard_B2s', { team: 'corp-it', role: 'bastion' }, {
          osProfile: { computerName: 'vm-jumpbox', adminUsername: 'corpadmin', linuxConfiguration: { disablePasswordAuthentication: false, provisionVMAgent: true } },
        }),
        ...appVms.map((v) => vm(v, 'rg-app-prod', 'Standard_D4s_v5', { team: 'corp-apps', role: 'app' })),
      ],
      'Microsoft.Compute/disks': [disk('vm-jumpbox', 'rg-mgmt'), ...appVms.map((v) => disk(v, 'rg-app-prod'))],
    },
    sqlServers: [
      // The legacy ERP database: a contractor added an allow-all firewall rule during a migration.
      {
        server: {
          id: rid('rg-legacy', 'Microsoft.Sql/servers', 'acme-sql-legacy'),
          name: 'acme-sql-legacy',
          type: 'Microsoft.Sql/servers',
          location: LOCATION,
          tags: { ...TAGS, team: 'corp-it', app: 'erp-legacy' },
          properties: { version: '12.0', administratorLogin: 'sqladmin', publicNetworkAccess: 'Enabled', minimalTlsVersion: '1.2', state: 'Ready', fullyQualifiedDomainName: 'acme-sql-legacy.database.windows.net' },
        },
        firewallRules: [
          { name: 'AllowAll', start: '0.0.0.0', end: '255.255.255.255' },
          { name: 'AllowAllWindowsAzureIps', start: '0.0.0.0', end: '0.0.0.0' },
        ],
        auditing: { state: 'Enabled', retentionDays: 0 },
        adAdmin: 'sql-admins@acme.example',
        databases: [
          { name: 'erp', tde: true },
          { name: 'erp-reporting', tde: true },
        ],
      },
      {
        server: {
          id: rid('rg-data', 'Microsoft.Sql/servers', 'acme-sql-core'),
          name: 'acme-sql-core',
          type: 'Microsoft.Sql/servers',
          location: LOCATION,
          tags: { ...TAGS, team: 'corp-apps' },
          properties: { version: '12.0', administratorLogin: 'sqladmin', publicNetworkAccess: 'Disabled', minimalTlsVersion: '1.2', state: 'Ready', fullyQualifiedDomainName: 'acme-sql-core.database.windows.net' },
        },
        firewallRules: [],
        auditing: { state: 'Enabled', retentionDays: 365 },
        adAdmin: 'sql-admins@acme.example',
        databases: [
          { name: 'hr', tde: true },
          { name: 'intranet', tde: true },
          { name: 'ticketing', tde: true },
        ],
      },
    ],
  };
}
