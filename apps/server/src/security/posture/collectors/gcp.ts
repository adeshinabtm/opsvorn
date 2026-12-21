// GCP collector: Resource Manager, Logging, IAM, Cloud Storage, Compute and Cloud SQL REST APIs
// through the posture HTTP transport, normalized to the shapes in baselines.ts. Read-only.
import type { HttpTransport } from '../cloudapi';
import type { CollectedResource } from '../types';
import {
  Collection,
  JsonClient,
  PERSONAL_DOMAINS,
  arrOf,
  isWorld,
  lastSegment,
  mapLimit,
  markUnknown,
  normalizeProtocol,
  obj,
  portRange,
  strArr,
  toIso,
  worldOpenPorts,
  type CollectResult,
  type NormalizedIngress,
} from './common';

export interface GcpCollectOptions {
  projects: string[];
  now: number;
  signal?: AbortSignal;
}

const CRM = 'https://cloudresourcemanager.googleapis.com/v1';
const LOGGING = 'https://logging.googleapis.com/v2';
const IAM = 'https://iam.googleapis.com/v1';
const STORAGE = 'https://storage.googleapis.com/storage/v1';
const COMPUTE = 'https://compute.googleapis.com/compute/v1';
const SQL = 'https://sqladmin.googleapis.com/v1';

const PRIMITIVE = new Set(['roles/owner', 'roles/editor']);
const isAdminRole = (role: string) => PRIMITIVE.has(role) || /admin(\.v\d+)?$/i.test(role.replace(/^roles\//, ''));
const PUBLIC_MEMBERS = new Set(['allUsers', 'allAuthenticatedUsers']);
const KMS_CRYPTO = ['roles/cloudkms.cryptoKeyEncrypterDecrypter', 'roles/cloudkms.cryptoKeyEncrypter', 'roles/cloudkms.cryptoKeyDecrypter'];
const DEFAULT_COMPUTE_SA = /^\d+-compute@developer\.gserviceaccount\.com$/;
const CLOUD_PLATFORM = 'https://www.googleapis.com/auth/cloud-platform';

const truthy = (v: unknown) => /^(true|1|yes)$/i.test(String(v ?? '').trim());
const metadataMap = (m: unknown): Record<string, string> =>
  Object.fromEntries(arrOf(obj(m).items).map((i) => [String(i.key ?? ''), String(i.value ?? '')]));
const labels = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(obj(v)).map(([k, x]) => [k, String(x)]));
const zoneRegion = (zone: string) => zone.replace(/-[a-z]$/, '');

function memberKind(member: string): { kind: string; id: string; domain: string | null } {
  if (PUBLIC_MEMBERS.has(member)) return { kind: member, id: member, domain: null };
  const i = member.indexOf(':');
  const kind = i > 0 ? member.slice(0, i) : 'unknown';
  const id = i > 0 ? member.slice(i + 1).replace(/\?uid=\d+$/, '') : member;
  const domain = kind === 'domain' ? id : id.includes('@') ? id.split('@').pop()!.toLowerCase() : null;
  return { kind, id, domain };
}

export async function collectGcp(transport: HttpTransport, opts: GcpCollectOptions): Promise<CollectResult> {
  const api = new JsonClient(transport, opts.signal);
  const col = new Collection(opts.signal);
  const projects = [...new Set(opts.projects.filter(Boolean))];
  if (!projects.length) throw new Error('no GCP project configured (set config.projectIds or the account external id)');

  for (const project of projects) {
    const p = encodeURIComponent(project);
    // The project itself must be readable; everything else is collected best-effort.
    const meta = await api.get(`${CRM}/projects/${p}`);
    const policy = await col.section(
      `${project}:iam-policy`,
      () => api.request(`${CRM}/projects/${p}:getIamPolicy`, { method: 'POST', body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }) }),
      { types: ['gcp.iam.member'] },
    );
    const sinks = await col.section(`${project}:logging`, () => api.googlePages(`${LOGGING}/projects/${p}/sinks`, 'sinks'));
    const computeProject = await col.section(`${project}:compute-project`, () => api.get(`${COMPUTE}/projects/${p}`));
    const networks = await col.section(`${project}:networks`, () => api.googlePages(`${COMPUTE}/projects/${p}/global/networks`, 'items'));
    const projectMeta = metadataMap(computeProject?.commonInstanceMetadata);

    // ---------------------------------------------------------------- IAM bindings by member
    const rolesBy = new Map<string, Set<string>>();
    for (const b of arrOf(policy?.bindings)) {
      if (b.condition) continue; // conditional grants are time/resource bound; not treated as standing access
      for (const m of strArr(b.members)) {
        if (!rolesBy.has(m)) rolesBy.set(m, new Set());
        rolesBy.get(m)!.add(String(b.role));
      }
    }

    // ---------------------------------------------------------------- project
    const audit = arrOf(policy?.auditConfigs).find((a) => a.service === 'allServices');
    const logTypes = arrOf(audit?.auditLogConfigs);
    const projectRes = col.add({
      resourceId: `//cloudresourcemanager.googleapis.com/projects/${project}`,
      type: 'gcp.project',
      name: String(meta.name ?? project),
      region: null,
      tags: labels(meta.labels),
      relationships: [],
      config: {
        projectId: project,
        projectNumber: meta.projectNumber ? String(meta.projectNumber) : null,
        auditLogging: {
          allServices: !!audit,
          dataRead: logTypes.some((l) => l.logType === 'DATA_READ'),
          dataWrite: logTypes.some((l) => l.logType === 'DATA_WRITE'),
          exemptedMembers: [...new Set(logTypes.flatMap((l) => strArr(l.exemptedMembers)))],
        },
        logSinks: {
          total: sinks?.length ?? 0,
          allLogs: (sinks ?? []).filter((s) => !s.disabled && !String(s.filter ?? '').trim()).length,
        },
        defaultNetwork: (networks ?? []).some((n) => n.name === 'default'),
        osLogin: truthy(projectMeta['enable-oslogin']),
      },
    });
    if (!policy) markUnknown(projectRes, 'auditLogging');
    if (!sinks) markUnknown(projectRes, 'logSinks');
    if (!networks) markUnknown(projectRes, 'defaultNetwork');
    if (!computeProject) markUnknown(projectRes, 'osLogin');

    // ---------------------------------------------------------------- service accounts
    const saEmails = new Set<string>();
    await col.section(
      `${project}:service-accounts`,
      async () => {
        const accounts = await api.googlePages(`${IAM}/projects/${p}/serviceAccounts`, 'accounts');
        await mapLimit(accounts, 6, async (sa) => {
          const email = String(sa.email ?? '');
          saEmails.add(email);
          const keys = await api.get(`${IAM}/projects/${p}/serviceAccounts/${encodeURIComponent(email)}/keys?keyTypes=USER_MANAGED`);
          const roles = [...(rolesBy.get(`serviceAccount:${email}`) ?? [])].sort();
          const r = col.add({
            resourceId: `//iam.googleapis.com/projects/${project}/serviceAccounts/${email}`,
            type: 'gcp.iam.service-account',
            name: email,
            region: null,
            tags: {},
            relationships: [],
            config: {
              email,
              displayName: sa.displayName ? String(sa.displayName) : null,
              disabled: sa.disabled === true,
              defaultCompute: DEFAULT_COMPUTE_SA.test(email),
              userManagedKeys: arrOf(keys.keys)
                .filter((k) => !k.disabled)
                .map((k) => ({ id: lastSegment(k.name), createdAt: toIso(k.validAfterTime), expiresAt: toIso(k.validBeforeTime) })),
              roles,
              adminRoles: roles.filter(isAdminRole),
            },
          });
          if (!policy) markUnknown(r, 'roles', 'adminRoles');
        });
      },
      { types: ['gcp.iam.service-account'] },
    );

    // ---------------------------------------------------------------- members (users, groups, domains, public)
    for (const [member, set] of rolesBy) {
      const { kind, id, domain } = memberKind(member);
      if (kind === 'serviceAccount' && saEmails.has(id)) continue;
      if (kind === 'deleted') continue;
      const roles = [...set].sort();
      col.add({
        resourceId: `//cloudresourcemanager.googleapis.com/projects/${project}/members/${member}`,
        type: 'gcp.iam.member',
        name: member,
        region: null,
        tags: {},
        relationships: [],
        config: {
          member,
          kind,
          domain,
          roles,
          primitiveRoles: roles.filter((r) => PRIMITIVE.has(r)),
          adminRoles: roles.filter(isAdminRole),
          saUserAtProject: roles.includes('roles/iam.serviceAccountUser') || roles.includes('roles/iam.serviceAccountTokenCreator'),
          kmsAdminAndCrypto: roles.includes('roles/cloudkms.admin') && KMS_CRYPTO.some((k) => roles.includes(k)),
          saAdminAndUser: roles.includes('roles/iam.serviceAccountAdmin') && roles.includes('roles/iam.serviceAccountUser'),
          personalAccount: kind === 'user' && !!domain && PERSONAL_DOMAINS.has(domain),
        },
      });
    }

    // ---------------------------------------------------------------- storage
    await col.section(
      `${project}:storage`,
      async () => {
        const buckets = await api.googlePages(`${STORAGE}/b?project=${p}&projection=full`, 'items');
        await mapLimit(buckets, 6, async (b) => {
          const name = String(b.name);
          const iam = await api.get(`${STORAGE}/b/${encodeURIComponent(name)}/iam`);
          const iamCfg = obj(b.iamConfiguration);
          const pap = String(iamCfg.publicAccessPrevention ?? 'inherited');
          const publicMembers = [...new Set(arrOf(iam.bindings).flatMap((x) => strArr(x.members).filter((m) => PUBLIC_MEMBERS.has(m))))];
          col.add({
            resourceId: `//storage.googleapis.com/${name}`,
            type: 'gcp.storage.bucket',
            name,
            region: String(b.location ?? 'US').toLowerCase(),
            tags: labels(b.labels),
            relationships: [],
            config: {
              location: String(b.location ?? 'US'),
              storageClass: String(b.storageClass ?? 'STANDARD'),
              uniformBucketLevelAccess: obj(iamCfg.uniformBucketLevelAccess).enabled === true,
              publicAccessPrevention: pap,
              public: publicMembers.length > 0 && pap !== 'enforced',
              publicMembers,
              versioning: obj(b.versioning).enabled === true,
              logging: !!obj(b.logging).logBucket,
              retentionPolicy: !!b.retentionPolicy,
              cmek: !!obj(b.encryption).defaultKmsKeyName,
              createdAt: toIso(b.timeCreated),
            },
          });
        });
      },
      { types: ['gcp.storage.bucket'] },
    );

    // ---------------------------------------------------------------- firewalls
    const worldByNetwork = new Map<string, Array<{ ingress: NormalizedIngress[]; targetTags: string[]; all: boolean }>>();
    let firewallFailed = false;
    await col.section(
      `${project}:firewalls`,
      async () => {
        for (const f of await api.googlePages(`${COMPUTE}/projects/${p}/global/firewalls`, 'items')) {
          const name = String(f.name);
          const network = lastSegment(f.network);
          const direction = String(f.direction ?? 'INGRESS');
          const sourceRanges = strArr(f.sourceRanges);
          const sources = [...sourceRanges, ...strArr(f.sourceTags).map((t) => `tag:${t}`), ...strArr(f.sourceServiceAccounts).map((s) => `sa:${s}`)];
          const ingress: NormalizedIngress[] =
            direction === 'INGRESS'
              ? arrOf(f.allowed).flatMap((a) => {
                  const protocol = normalizeProtocol(a.IPProtocol);
                  const ranges = protocol === 'all' || !strArr(a.ports).length ? [[0, 65535] as [number, number]] : strArr(a.ports).map(portRange);
                  return ranges.flatMap(([fromPort, toPort]) => sources.map((source) => ({ protocol, fromPort, toPort, source, world: isWorld(source) })));
                })
              : [];
          const disabled = f.disabled === true;
          if (!disabled && ingress.some((x) => x.world)) {
            const list = worldByNetwork.get(network) ?? [];
            list.push({ ingress, targetTags: strArr(f.targetTags), all: !strArr(f.targetTags).length && !strArr(f.targetServiceAccounts).length });
            worldByNetwork.set(network, list);
          }
          col.add({
            resourceId: `//compute.googleapis.com/projects/${project}/global/firewalls/${name}`,
            type: 'gcp.compute.firewall',
            name,
            region: 'global',
            tags: {},
            relationships: [{ type: 'in-network', target: `//compute.googleapis.com/projects/${project}/global/networks/${network}` }],
            config: {
              network,
              direction,
              disabled,
              priority: Number(f.priority ?? 1000),
              logging: obj(f.logConfig).enable === true,
              sourceRanges,
              targetTags: strArr(f.targetTags),
              ingress,
            },
          });
        }
      },
      { types: ['gcp.compute.firewall'], onFail: () => (firewallFailed = true) },
    );

    // ---------------------------------------------------------------- instances
    await col.section(
      `${project}:instances`,
      async () => {
        let token: string | undefined;
        for (let page = 0; page < 50; page++) {
          const doc = await api.get(`${COMPUTE}/projects/${p}/aggregated/instances${token ? `?pageToken=${encodeURIComponent(token)}` : ''}`);
          for (const scoped of Object.values(obj(doc.items))) {
            for (const i of arrOf(obj(scoped).instances)) addInstance(i);
          }
          token = typeof doc.nextPageToken === 'string' && doc.nextPageToken ? doc.nextPageToken : undefined;
          if (!token) break;
        }
      },
      { types: ['gcp.compute.instance'] },
    );

    function addInstance(i: Record<string, unknown>) {
      const name = String(i.name);
      const zone = lastSegment(i.zone);
      const nics = arrOf(i.networkInterfaces);
      const publicIp = nics.some((n) => arrOf(n.accessConfigs).length > 0);
      const network = lastSegment(nics[0]?.network);
      const sa = arrOf(i.serviceAccounts)[0];
      const email = sa ? String(sa.email ?? '') : null;
      const scopes = strArr(sa?.scopes);
      const md = metadataMap(i.metadata);
      const shielded = obj(i.shieldedInstanceConfig);
      const tags = strArr(obj(i.tags).items);
      const world = (worldByNetwork.get(network) ?? []).filter((w) => w.all || w.targetTags.some((t) => tags.includes(t))).flatMap((w) => w.ingress);
      const status = String(i.status ?? 'UNKNOWN');
      const r: CollectedResource = col.add({
        resourceId: `//compute.googleapis.com/projects/${project}/zones/${zone}/instances/${name}`,
        type: 'gcp.compute.instance',
        name,
        region: zoneRegion(zone),
        tags: labels(i.labels),
        relationships: [
          ...(network ? [{ type: 'in-network', target: `//compute.googleapis.com/projects/${project}/global/networks/${network}` }] : []),
          ...(email ? [{ type: 'runs-as', target: `//iam.googleapis.com/projects/${project}/serviceAccounts/${email}` }] : []),
        ],
        config: {
          zone,
          status,
          machineType: lastSegment(i.machineType),
          network,
          networkTags: tags,
          publicIp,
          serviceAccount: email,
          defaultServiceAccount: !!email && DEFAULT_COMPUTE_SA.test(email),
          scopes,
          fullApiScope: scopes.includes(CLOUD_PLATFORM),
          shieldedVm: { secureBoot: shielded.enableSecureBoot === true, vtpm: shielded.enableVtpm === true, integrityMonitoring: shielded.enableIntegrityMonitoring === true },
          ipForwarding: i.canIpForward === true,
          serialPort: truthy(md['serial-port-enable']),
          blockProjectSshKeys: truthy(md['block-project-ssh-keys']),
          osLogin: md['enable-oslogin'] !== undefined ? truthy(md['enable-oslogin']) : truthy(projectMeta['enable-oslogin']),
          exposure: { internet: publicIp && status === 'RUNNING' && world.length > 0, openPorts: publicIp ? worldOpenPorts(world) : [] },
        },
      });
      if (firewallFailed) markUnknown(r, 'exposure');
      if (!computeProject && md['enable-oslogin'] === undefined) markUnknown(r, 'osLogin');
    }

    // ---------------------------------------------------------------- Cloud SQL
    await col.section(
      `${project}:sql`,
      async () => {
        for (const db of await api.googlePages(`${SQL}/projects/${p}/instances`, 'items')) {
          const name = String(db.name);
          const settings = obj(db.settings);
          const ip = obj(settings.ipConfiguration);
          const backup = obj(settings.backupConfiguration);
          const nets = arrOf(ip.authorizedNetworks).map((n) => String(n.value ?? ''));
          const sslMode = ip.sslMode ? String(ip.sslMode) : ip.requireSsl === true ? 'TRUSTED_CLIENT_CERTIFICATE_REQUIRED' : 'ALLOW_UNENCRYPTED_AND_ENCRYPTED';
          col.add({
            resourceId: `//sqladmin.googleapis.com/projects/${project}/instances/${name}`,
            type: 'gcp.sql.instance',
            name,
            region: db.region ? String(db.region) : null,
            tags: labels(settings.userLabels),
            relationships: [],
            config: {
              databaseVersion: String(db.databaseVersion ?? ''),
              tier: settings.tier ? String(settings.tier) : null,
              publicIp: ip.ipv4Enabled === true,
              authorizedNetworks: nets,
              worldAuthorized: ip.ipv4Enabled === true && nets.some((n) => isWorld(n)),
              requireSsl: ip.requireSsl === true || sslMode !== 'ALLOW_UNENCRYPTED_AND_ENCRYPTED',
              sslMode,
              backups: backup.enabled === true,
              pointInTimeRecovery: backup.pointInTimeRecoveryEnabled === true || backup.binaryLogEnabled === true,
            },
          });
        }
      },
      { types: ['gcp.sql.instance'] },
    );
  }

  return col.result(projects[0]);
}
