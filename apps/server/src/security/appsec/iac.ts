import { parseAllDocuments } from 'yaml';
import type { AppsecSeverity, ScanIssue } from './types';

// IaC misconfiguration checks: Kubernetes manifests (YAML or JSON, multi-document, Lists), Terraform
// plans (`terraform show -json plan.out`) and Dockerfiles. Each check is a rule in IAC_RULES.

export type IacFormat = 'kubernetes' | 'terraform-plan' | 'dockerfile';

export interface IacRule {
  id: string;
  title: string;
  severity: AppsecSeverity;
  target: IacFormat;
  remediation: string;
}

const rule = (id: string, target: IacFormat, severity: AppsecSeverity, title: string, remediation: string): IacRule => ({ id, target, severity, title, remediation });

export const IAC_RULES: Record<string, IacRule> = Object.fromEntries(
  [
    rule('K8S-PRIVILEGED', 'kubernetes', 'critical', 'Privileged container', 'Remove securityContext.privileged; grant only the specific capabilities the workload needs.'),
    rule('K8S-HOST-NAMESPACE', 'kubernetes', 'high', 'Pod shares host namespaces', 'Remove hostNetwork, hostPID and hostIPC unless the workload is a node agent.'),
    rule('K8S-HOSTPATH', 'kubernetes', 'high', 'hostPath volume', 'Use persistent volumes, emptyDir or projected volumes instead of mounting node paths.'),
    rule('K8S-RUN-AS-ROOT', 'kubernetes', 'medium', 'Container may run as root', 'Set securityContext.runAsNonRoot: true and a non-zero runAsUser.'),
    rule('K8S-PRIV-ESCALATION', 'kubernetes', 'medium', 'Privilege escalation allowed', 'Set securityContext.allowPrivilegeEscalation: false.'),
    rule('K8S-CAPABILITIES', 'kubernetes', 'high', 'Dangerous capabilities added', 'Drop ALL capabilities and add back only what is required (never SYS_ADMIN, NET_ADMIN or ALL).'),
    rule('K8S-NO-LIMITS', 'kubernetes', 'low', 'No CPU or memory limits', 'Set resources.limits.cpu and resources.limits.memory so one pod cannot starve the node.'),
    rule('K8S-LATEST-TAG', 'kubernetes', 'low', 'Image uses latest or no tag', 'Pin images to a version tag or, better, a digest (image@sha256:…).'),
    rule('K8S-WRITABLE-ROOT-FS', 'kubernetes', 'low', 'Writable root filesystem', 'Set securityContext.readOnlyRootFilesystem: true and mount writable emptyDir volumes where needed.'),
    rule('K8S-ENV-SECRET', 'kubernetes', 'high', 'Secret in plain environment variable', 'Reference a Secret with valueFrom.secretKeyRef instead of an inline value.'),
    rule('K8S-RBAC-WILDCARD', 'kubernetes', 'high', 'RBAC role grants every verb on every resource', 'List the verbs and resources the subject needs instead of "*".'),
    rule('K8S-CLUSTER-ADMIN', 'kubernetes', 'high', 'Binding to cluster-admin', 'Bind a narrower ClusterRole; cluster-admin can read every Secret and change everything.'),
    rule('K8S-LB-OPEN', 'kubernetes', 'low', 'LoadBalancer service open to the internet', 'Set spec.loadBalancerSourceRanges or put the service behind an ingress with authentication.'),
    rule('TF-S3-PUBLIC-ACL', 'terraform-plan', 'high', 'S3 bucket with a public ACL', 'Use the private ACL and serve public content through CloudFront with origin access control.'),
    rule('TF-S3-PUBLIC-ACCESS-BLOCK', 'terraform-plan', 'medium', 'S3 public access block disabled', 'Enable all four settings of aws_s3_bucket_public_access_block.'),
    rule('TF-S3-PUBLIC-POLICY', 'terraform-plan', 'high', 'S3 bucket policy allows everyone', 'Remove "Principal": "*" statements or restrict them with conditions.'),
    rule('TF-SG-OPEN', 'terraform-plan', 'high', 'Security group open to the internet on a sensitive port', 'Restrict the CIDR blocks to known ranges or use a bastion / SSM Session Manager.'),
    rule('TF-DB-PUBLIC', 'terraform-plan', 'high', 'Database publicly accessible', 'Set publicly_accessible = false and reach the database from inside the VPC.'),
    rule('TF-DB-UNENCRYPTED', 'terraform-plan', 'medium', 'Database storage not encrypted', 'Set storage_encrypted = true (requires a new instance for existing databases).'),
    rule('TF-EBS-UNENCRYPTED', 'terraform-plan', 'medium', 'EBS volume not encrypted', 'Set encrypted = true or enable EBS encryption by default for the account.'),
    rule('TF-IAM-WILDCARD', 'terraform-plan', 'high', 'IAM policy allows every action on every resource', 'Grant specific actions on specific resource ARNs.'),
    rule('TF-GCS-PUBLIC', 'terraform-plan', 'high', 'Cloud Storage bucket readable by everyone', 'Remove allUsers / allAuthenticatedUsers members.'),
    rule('TF-GCP-FIREWALL-OPEN', 'terraform-plan', 'high', 'GCP firewall open to the internet on a sensitive port', 'Restrict source_ranges or use Identity-Aware Proxy for administrative access.'),
    rule('TF-AZURE-STORAGE-PUBLIC', 'terraform-plan', 'high', 'Azure storage allows public blob access', 'Set allow_nested_items_to_be_public = false.'),
    rule('TF-AZURE-TLS', 'terraform-plan', 'medium', 'Azure storage accepts TLS older than 1.2', 'Set min_tls_version = "TLS1_2".'),
    rule('TF-AZURE-NSG-OPEN', 'terraform-plan', 'high', 'Network security rule open to the internet on a sensitive port', 'Restrict source_address_prefix or use Azure Bastion.'),
    rule('TF-LB-HTTP', 'terraform-plan', 'low', 'Load balancer listener serves plain HTTP', 'Redirect HTTP to HTTPS or listen on HTTPS only.'),
    rule('TF-CLOUDTRAIL-VALIDATION', 'terraform-plan', 'low', 'CloudTrail log file validation disabled', 'Set enable_log_file_validation = true.'),
    rule('DF-ROOT-USER', 'dockerfile', 'medium', 'Image runs as root', 'Add a USER instruction with a non-root user before the final CMD/ENTRYPOINT.'),
    rule('DF-LATEST-TAG', 'dockerfile', 'low', 'Base image uses latest or no tag', 'Pin the base image to a version tag or digest.'),
    rule('DF-ADD-URL', 'dockerfile', 'low', 'ADD downloads from a URL', 'Download with curl/wget and verify a checksum, or COPY the file from the build context.'),
    rule('DF-CURL-PIPE-SHELL', 'dockerfile', 'medium', 'Remote script piped to a shell', 'Download the script, verify its checksum or signature, then run it.'),
    rule('DF-SECRET-ENV', 'dockerfile', 'high', 'Secret baked into the image', 'Use build secrets (RUN --mount=type=secret) and runtime environment variables instead of ENV/ARG values.'),
  ].map((r) => [r.id, r]),
);

const SECRET_NAME = /(?:passw(?:or)?d|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credentials?)$/i;
const SENSITIVE_PORTS = [22, 23, 3389, 5900, 3306, 5432, 1433, 1521, 6379, 9200, 9300, 27017, 11211, 2375, 2376, 5601, 8500];
const PUBLIC_CIDRS = new Set(['0.0.0.0/0', '::/0', '*', 'internet', 'any', '0.0.0.0']);

type J = Record<string, unknown>;
const obj = (x: unknown): J => (x && typeof x === 'object' && !Array.isArray(x) ? (x as J) : {});
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
const str = (x: unknown): string => (typeof x === 'string' ? x : typeof x === 'number' ? String(x) : '');

function issue(id: string, resource: string, location: string, message: string, severity?: AppsecSeverity): ScanIssue {
  const r = IAC_RULES[id]!;
  return { rule: id, title: r.title, severity: severity ?? r.severity, resource, location, message, remediation: r.remediation };
}

// ----------------------------------------------------------------------------------------- detection

export function detectIacFormat(content: string, filename?: string | null): IacFormat | null {
  const name = (filename ?? '').split(/[\\/]/).pop()!.toLowerCase();
  if (name === 'dockerfile' || name.endsWith('.dockerfile') || name.startsWith('dockerfile.')) return 'dockerfile';
  const text = content.replace(/^\uFEFF/, '').trimStart();
  if (text.startsWith('{')) {
    try {
      const doc = obj(JSON.parse(text));
      if (doc.format_version !== undefined && (doc.resource_changes || doc.planned_values)) return 'terraform-plan';
      if (doc.apiVersion && doc.kind) return 'kubernetes';
    } catch {
      return null;
    }
    return null;
  }
  if (/^(?:#[^\n]*\n|\s*\n|ARG\s[^\n]*\n)*FROM\s+\S/i.test(text)) return 'dockerfile';
  if (/^\s*apiVersion\s*:/m.test(text) && /^\s*kind\s*:/m.test(text)) return 'kubernetes';
  return null;
}

/** Runs the checks for the artifact's format. Throws a user-facing error for unparseable input. */
export function scanIac(content: string, format: IacFormat, filename = 'artifact'): ScanIssue[] {
  if (format === 'kubernetes') return scanKubernetes(content);
  if (format === 'terraform-plan') return scanTerraformPlan(content);
  return scanDockerfile(content, filename);
}

// ---------------------------------------------------------------------------------------- kubernetes

export function parseKubernetesDocs(content: string): J[] {
  const text = content.replace(/^\uFEFF/, '');
  let docs: unknown[];
  if (text.trimStart().startsWith('{') || text.trimStart().startsWith('[')) {
    try {
      const d = JSON.parse(text) as unknown;
      docs = Array.isArray(d) ? d : [d];
    } catch (err) {
      throw new Error(`invalid JSON: ${(err as Error).message}`);
    }
  } else {
    const parsed = parseAllDocuments(text);
    const list = Array.isArray(parsed) ? parsed : [];
    docs = [];
    for (const d of list) {
      if (d.errors.length) throw new Error(`invalid YAML: ${d.errors[0]!.message.split('\n')[0]}`);
      docs.push(d.toJS({ maxAliasCount: 100 }));
    }
  }
  const out: J[] = [];
  const add = (d: unknown) => {
    const o = obj(d);
    if (Array.isArray(o.items) && /List$/.test(str(o.kind))) o.items.forEach(add);
    else if (o.kind) out.push(o);
  };
  docs.forEach(add);
  return out;
}

function podSpecOf(doc: J): { spec: J; path: string } | null {
  const kind = str(doc.kind);
  const spec = obj(doc.spec);
  if (kind === 'Pod') return { spec, path: 'spec' };
  if (['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'ReplicationController', 'Job'].includes(kind)) return { spec: obj(obj(spec.template).spec), path: 'spec.template.spec' };
  if (kind === 'CronJob') return { spec: obj(obj(obj(obj(spec.jobTemplate).spec).template).spec), path: 'spec.jobTemplate.spec.template.spec' };
  return null;
}

function imageUnpinned(image: string): boolean {
  if (!image || image.includes('@sha256:')) return false;
  const last = image.split('/').pop()!;
  const tag = last.includes(':') ? last.slice(last.lastIndexOf(':') + 1) : '';
  return !tag || tag === 'latest';
}

const DANGEROUS_CAPS = new Set(['ALL', 'SYS_ADMIN', 'NET_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'DAC_READ_SEARCH', 'SYS_RAWIO', 'BPF']);

export function scanKubernetes(content: string): ScanIssue[] {
  const out: ScanIssue[] = [];
  for (const doc of parseKubernetesDocs(content)) {
    const kind = str(doc.kind);
    const meta = obj(doc.metadata);
    const resource = `${kind}/${str(meta.namespace) || 'default'}/${str(meta.name) || '(unnamed)'}`;
    if ((kind === 'ClusterRole' || kind === 'Role') && Array.isArray(doc.rules)) {
      doc.rules.forEach((r, i) => {
        const verbs = arr(obj(r).verbs).map(str);
        const resources = arr(obj(r).resources).map(str);
        if (verbs.includes('*') && resources.includes('*')) out.push(issue('K8S-RBAC-WILDCARD', resource, `rules[${i}]`, `${resource} allows every verb on every resource.`));
      });
    }
    if (kind === 'ClusterRoleBinding' || kind === 'RoleBinding') {
      if (str(obj(doc.roleRef).name) === 'cluster-admin') {
        const subjects = arr(doc.subjects).map((s) => `${str(obj(s).kind)} ${str(obj(s).name)}`.trim());
        const sev: AppsecSeverity = subjects.some((s) => /^(?:Group system:(?:authenticated|unauthenticated)|User system:anonymous)$/.test(s)) ? 'critical' : 'high';
        out.push(issue('K8S-CLUSTER-ADMIN', resource, 'roleRef', `${resource} grants cluster-admin to ${subjects.join(', ') || 'its subjects'}.`, sev));
      }
    }
    if (kind === 'Service' && str(obj(doc.spec).type) === 'LoadBalancer' && !arr(obj(doc.spec).loadBalancerSourceRanges).length) {
      const internal = Object.keys(obj(meta.annotations)).some((k) => /internal/i.test(k));
      if (!internal) out.push(issue('K8S-LB-OPEN', resource, 'spec.type', `${resource} is a LoadBalancer reachable from any address.`));
    }
    const pod = podSpecOf(doc);
    if (!pod) continue;
    const { spec, path } = pod;
    for (const f of ['hostNetwork', 'hostPID', 'hostIPC']) {
      if (spec[f] === true) out.push(issue('K8S-HOST-NAMESPACE', resource, `${path}.${f}`, `${resource} sets ${f}: true.`));
    }
    arr(spec.volumes).forEach((v, i) => {
      const hp = obj(obj(v).hostPath);
      if (!Object.keys(hp).length && !obj(v).hostPath) return;
      const p = str(hp.path);
      const critical = p === '/' || /docker\.sock|containerd\.sock|crio\.sock|^\/etc\/?$|^\/proc|^\/var\/run\/?$|^\/root/.test(p);
      out.push(issue('K8S-HOSTPATH', resource, `${path}.volumes[${i}].hostPath`, `${resource} mounts the node path ${p || '(unknown)'}.`, critical ? 'critical' : undefined));
    });
    const podSc = obj(spec.securityContext);
    const containers: Array<{ c: J; loc: string }> = [];
    for (const key of ['initContainers', 'containers', 'ephemeralContainers']) arr(spec[key]).forEach((c, i) => containers.push({ c: obj(c), loc: `${path}.${key}[${i}]` }));
    for (const { c, loc } of containers) {
      const name = str(c.name) || loc;
      const sc = obj(c.securityContext);
      const where = `${resource} container ${name}`;
      if (sc.privileged === true) out.push(issue('K8S-PRIVILEGED', resource, `${loc}.securityContext.privileged`, `${where} runs privileged.`));
      if (sc.allowPrivilegeEscalation !== false && sc.privileged !== true) out.push(issue('K8S-PRIV-ESCALATION', resource, `${loc}.securityContext.allowPrivilegeEscalation`, `${where} does not set allowPrivilegeEscalation: false.`));
      const nonRoot = sc.runAsNonRoot ?? podSc.runAsNonRoot;
      const user = sc.runAsUser ?? podSc.runAsUser;
      if (user === 0 || (nonRoot !== true && !(typeof user === 'number' && user > 0))) {
        out.push(issue('K8S-RUN-AS-ROOT', resource, `${loc}.securityContext`, user === 0 ? `${where} runs as UID 0.` : `${where} does not require a non-root user.`));
      }
      const caps = arr(obj(sc.capabilities).add).map((x) => str(x).toUpperCase().replace(/^CAP_/, ''));
      const bad = caps.filter((x) => DANGEROUS_CAPS.has(x));
      if (bad.length) out.push(issue('K8S-CAPABILITIES', resource, `${loc}.securityContext.capabilities.add`, `${where} adds ${bad.join(', ')}.`));
      if (!loc.includes('ephemeralContainers')) {
        const limits = obj(obj(c.resources).limits);
        const missing = ['cpu', 'memory'].filter((k) => limits[k] === undefined || limits[k] === null || limits[k] === '');
        if (missing.length) out.push(issue('K8S-NO-LIMITS', resource, `${loc}.resources.limits`, `${where} has no ${missing.join(' or ')} limit.`));
      }
      const image = str(c.image);
      if (imageUnpinned(image)) out.push(issue('K8S-LATEST-TAG', resource, `${loc}.image`, `${where} uses ${image || 'an image'} without a pinned tag.`));
      if (sc.readOnlyRootFilesystem !== true) out.push(issue('K8S-WRITABLE-ROOT-FS', resource, `${loc}.securityContext.readOnlyRootFilesystem`, `${where} has a writable root filesystem.`));
      arr(c.env).forEach((e, i) => {
        const env = obj(e);
        const value = str(env.value);
        if (SECRET_NAME.test(str(env.name)) && value && !/^\$\(|^\$\{/.test(value)) {
          out.push(issue('K8S-ENV-SECRET', resource, `${loc}.env[${i}]`, `${where} sets ${str(env.name)} to an inline value.`));
        }
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------ terraform plan

export interface TfResource {
  address: string;
  type: string;
  values: J;
}

export function terraformResources(content: string): TfResource[] {
  let doc: J;
  try {
    doc = obj(JSON.parse(content.replace(/^\uFEFF/, '')));
  } catch (err) {
    throw new Error(`invalid Terraform plan JSON (use \`terraform show -json plan.out\`): ${(err as Error).message}`);
  }
  const out = new Map<string, TfResource>();
  const walk = (mod: J) => {
    for (const r of arr(mod.resources)) {
      const o = obj(r);
      if (str(o.mode) === 'data') continue;
      out.set(str(o.address), { address: str(o.address), type: str(o.type), values: obj(o.values) });
    }
    arr(mod.child_modules).forEach((m) => walk(obj(m)));
  };
  walk(obj(obj(doc.planned_values).root_module));
  for (const rc of arr(doc.resource_changes)) {
    const o = obj(rc);
    const change = obj(o.change);
    const actions = arr(change.actions).map(str);
    if (str(o.mode) === 'data' || (actions.length === 1 && actions[0] === 'delete')) continue;
    const addr = str(o.address);
    if (!out.has(addr) && change.after && typeof change.after === 'object') out.set(addr, { address: addr, type: str(o.type), values: obj(change.after) });
  }
  if (!out.size && doc.format_version === undefined) throw new Error('not a Terraform plan: expected planned_values or resource_changes');
  return [...out.values()];
}

const portsHitSensitive = (from: number, to: number) => (from <= 0 && to >= 65535) || SENSITIVE_PORTS.some((p) => p >= from && p <= to);
const describePorts = (from: number, to: number) => (from <= 0 && to >= 65535 ? 'all ports' : from === to ? `port ${from}` : `ports ${from}-${to}`);

function parsePortRange(raw: unknown): [number, number] | null {
  const s = str(raw).trim();
  if (!s || s === '*') return [0, 65535];
  const m = /^(\d+)(?:-(\d+))?$/.exec(s);
  return m ? [Number(m[1]), Number(m[2] ?? m[1])] : null;
}

function policyStatements(raw: unknown): J[] {
  let doc: unknown = raw;
  if (typeof raw === 'string') {
    try {
      doc = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return arr(obj(doc).Statement).map(obj);
}

export function scanTerraformPlan(content: string): ScanIssue[] {
  const out: ScanIssue[] = [];
  const resources = terraformResources(content);
  for (const { address, type, values: v } of resources) {
    switch (type) {
      case 'aws_s3_bucket':
      case 'aws_s3_bucket_acl': {
        const acl = str(v.acl);
        if (['public-read', 'public-read-write', 'authenticated-read'].includes(acl)) out.push(issue('TF-S3-PUBLIC-ACL', address, 'acl', `${address} uses the ${acl} ACL.`, acl === 'public-read-write' ? 'critical' : undefined));
        break;
      }
      case 'aws_s3_bucket_public_access_block': {
        const off = ['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets'].filter((k) => v[k] !== true);
        if (off.length) out.push(issue('TF-S3-PUBLIC-ACCESS-BLOCK', address, off.join(', '), `${address} leaves ${off.join(', ')} disabled.`));
        break;
      }
      case 'aws_s3_bucket_policy': {
        const open = policyStatements(v.policy).some((s) => str(s.Effect) === 'Allow' && (s.Principal === '*' || str(obj(s.Principal).AWS) === '*') && !s.Condition);
        if (open) out.push(issue('TF-S3-PUBLIC-POLICY', address, 'policy', `${address} allows "Principal": "*" without conditions.`));
        break;
      }
      case 'aws_security_group':
      case 'aws_security_group_rule':
      case 'aws_vpc_security_group_ingress_rule': {
        const rules = type === 'aws_security_group' ? arr(v.ingress).map(obj) : type === 'aws_security_group_rule' && str(v.type) !== 'ingress' ? [] : [v];
        rules.forEach((r, i) => {
          const cidrs = [...arr(r.cidr_blocks), ...arr(r.ipv6_cidr_blocks), r.cidr_ipv4, r.cidr_ipv6].map(str).filter(Boolean);
          if (!cidrs.some((c) => PUBLIC_CIDRS.has(c))) return;
          const proto = str(r.protocol ?? r.ip_protocol);
          const all = proto === '-1' || proto === 'all';
          const from = all ? 0 : Number(r.from_port ?? 0);
          const to = all ? 65535 : Number(r.to_port ?? from);
          if (portsHitSensitive(from, to)) out.push(issue('TF-SG-OPEN', address, type === 'aws_security_group' ? `ingress[${i}]` : 'cidr', `${address} allows ${describePorts(from, to)} from ${cidrs.filter((c) => PUBLIC_CIDRS.has(c)).join(', ')}.`));
        });
        break;
      }
      case 'aws_db_instance':
      case 'aws_rds_cluster':
      case 'aws_rds_cluster_instance': {
        if (v.publicly_accessible === true) out.push(issue('TF-DB-PUBLIC', address, 'publicly_accessible', `${address} is publicly accessible.`));
        if (type !== 'aws_rds_cluster_instance' && v.storage_encrypted !== true && !v.replicate_source_db) out.push(issue('TF-DB-UNENCRYPTED', address, 'storage_encrypted', `${address} does not encrypt its storage.`));
        break;
      }
      case 'aws_ebs_volume':
        if (v.encrypted !== true) out.push(issue('TF-EBS-UNENCRYPTED', address, 'encrypted', `${address} is not encrypted.`));
        break;
      case 'aws_iam_policy':
      case 'aws_iam_role_policy':
      case 'aws_iam_user_policy':
      case 'aws_iam_group_policy': {
        const wild = policyStatements(v.policy).some((s) => {
          const actions = arr(s.Action).map(str);
          const res = arr(s.Resource).map(str);
          return str(s.Effect) === 'Allow' && actions.some((a) => a === '*' || a === '*:*') && res.includes('*');
        });
        if (wild) out.push(issue('TF-IAM-WILDCARD', address, 'policy', `${address} allows "Action": "*" on "Resource": "*".`));
        break;
      }
      case 'google_storage_bucket_iam_member':
      case 'google_storage_bucket_iam_binding':
      case 'google_storage_bucket_acl': {
        const members = [...arr(v.member), ...arr(v.members), ...arr(v.role_entity)].map(str);
        const pub = members.filter((m) => /allUsers|allAuthenticatedUsers/.test(m));
        if (pub.length) out.push(issue('TF-GCS-PUBLIC', address, 'members', `${address} grants access to ${pub.join(', ')}.`));
        break;
      }
      case 'google_compute_firewall': {
        if (str(v.direction || 'INGRESS').toUpperCase() !== 'INGRESS') break;
        const ranges = arr(v.source_ranges).map(str);
        if (!ranges.some((r) => PUBLIC_CIDRS.has(r))) break;
        const hits: string[] = [];
        for (const a of arr(v.allow).map(obj)) {
          const ports = arr(a.ports).map(str);
          const proto = str(a.protocol);
          if (!ports.length && (proto === 'all' || proto === 'tcp' || proto === 'udp')) hits.push('all ports');
          for (const p of ports) {
            const r = parsePortRange(p);
            if (r && portsHitSensitive(r[0], r[1])) hits.push(describePorts(r[0], r[1]));
          }
        }
        if (hits.length) out.push(issue('TF-GCP-FIREWALL-OPEN', address, 'source_ranges', `${address} allows ${[...new Set(hits)].join(', ')} from 0.0.0.0/0.`));
        break;
      }
      case 'azurerm_storage_account': {
        if (v.allow_nested_items_to_be_public === true || v.allow_blob_public_access === true) out.push(issue('TF-AZURE-STORAGE-PUBLIC', address, 'allow_nested_items_to_be_public', `${address} allows public blob access.`));
        const tls = str(v.min_tls_version);
        if (tls === 'TLS1_0' || tls === 'TLS1_1') out.push(issue('TF-AZURE-TLS', address, 'min_tls_version', `${address} accepts ${tls.replace('_', ' ').replace('_', '.')}.`));
        break;
      }
      case 'azurerm_network_security_rule':
      case 'azurerm_network_security_group': {
        const rules = type === 'azurerm_network_security_group' ? arr(v.security_rule).map(obj) : [v];
        rules.forEach((r, i) => {
          if (str(r.direction) !== 'Inbound' || str(r.access) !== 'Allow') return;
          const sources = [r.source_address_prefix, ...arr(r.source_address_prefixes)].map((x) => str(x).toLowerCase()).filter(Boolean);
          if (!sources.some((s) => PUBLIC_CIDRS.has(s))) return;
          const ranges = [r.destination_port_range, ...arr(r.destination_port_ranges)].map(parsePortRange).filter((x): x is [number, number] => !!x);
          const hit = ranges.find(([a, b]) => portsHitSensitive(a, b));
          if (hit) out.push(issue('TF-AZURE-NSG-OPEN', address, type === 'azurerm_network_security_group' ? `security_rule[${i}]` : 'source_address_prefix', `${address} allows ${describePorts(hit[0], hit[1])} from the internet.`));
        });
        break;
      }
      case 'aws_lb_listener':
      case 'aws_alb_listener': {
        const redirect = arr(v.default_action).some((a) => str(obj(a).type) === 'redirect');
        if (str(v.protocol).toUpperCase() === 'HTTP' && !redirect) out.push(issue('TF-LB-HTTP', address, 'protocol', `${address} serves plain HTTP without redirecting to HTTPS.`));
        break;
      }
      case 'aws_cloudtrail':
        if (v.enable_log_file_validation !== true) out.push(issue('TF-CLOUDTRAIL-VALIDATION', address, 'enable_log_file_validation', `${address} does not validate log files.`));
        break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------- dockerfile

/** Dockerfile instructions with continuation lines joined. */
export function dockerInstructions(content: string): Array<{ line: number; op: string; args: string }> {
  const out: Array<{ line: number; op: string; args: string }> = [];
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let text = lines[i]!;
    if (/^\s*#/.test(text) || !text.trim()) continue;
    while (/\\\s*$/.test(text) && i + 1 < lines.length) {
      i++;
      const next = lines[i]!;
      text = text.replace(/\\\s*$/, ' ') + (/^\s*#/.test(next) ? '' : next.trim());
    }
    const m = /^\s*([A-Za-z]+)\s+([\s\S]*)$/.exec(text);
    if (m) out.push({ line: start + 1, op: m[1]!.toUpperCase(), args: m[2]!.trim() });
  }
  return out;
}

export function scanDockerfile(content: string, filename = 'Dockerfile'): ScanIssue[] {
  const out: ScanIssue[] = [];
  const ins = dockerInstructions(content);
  if (!ins.some((x) => x.op === 'FROM')) throw new Error('not a Dockerfile: no FROM instruction');
  const stages = new Set<string>();
  const args = new Map<string, string>();
  let lastFrom = 0;
  let user: { name: string; line: number } | null = null;
  for (const x of ins) {
    const at = `line ${x.line}`;
    if (x.op === 'ARG') {
      const [k, v] = x.args.split('=', 2) as [string, string | undefined];
      if (v !== undefined) args.set(k.trim(), v.trim().replace(/^["']|["']$/g, ''));
    }
    if (x.op === 'FROM') {
      lastFrom = x.line;
      user = null;
      const parts = x.args.split(/\s+/).filter((p) => !p.startsWith('--'));
      let image = parts[0] ?? '';
      image = image.replace(/\$\{?(\w+)\}?/g, (_, k: string) => args.get(k) ?? `$${k}`);
      if (parts[1]?.toLowerCase() === 'as' && parts[2]) stages.add(parts[2].toLowerCase());
      if (image !== 'scratch' && !stages.has(image.toLowerCase()) && !image.includes('$') && imageUnpinned(image)) {
        out.push(issue('DF-LATEST-TAG', filename, at, `FROM ${image} is not pinned to a version.`));
      }
    }
    if (x.op === 'USER') user = { name: x.args.split(':')[0]!.trim(), line: x.line };
    if (x.op === 'ADD' && /(?:^|\s)https?:\/\//i.test(x.args)) out.push(issue('DF-ADD-URL', filename, at, `ADD downloads ${x.args.split(/\s+/).find((a) => /^https?:/i.test(a))}.`));
    if (x.op === 'RUN' && /\b(?:curl|wget)\b[^|;&]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i.test(x.args)) out.push(issue('DF-CURL-PIPE-SHELL', filename, at, 'A downloaded script is piped straight into a shell.'));
    if (x.op === 'ENV' || x.op === 'ARG') {
      const pairs = x.args.includes('=') ? [...x.args.matchAll(/([\w.-]+)=("[^"]*"|'[^']*'|\S+)/g)].map((m) => [m[1]!, m[2]!.replace(/^["']|["']$/g, '')] as const) : [[x.args.split(/\s+/)[0]!, x.args.split(/\s+/).slice(1).join(' ')] as const];
      for (const [k, v] of pairs) {
        if (SECRET_NAME.test(k) && v && !/^\$/.test(v)) out.push(issue('DF-SECRET-ENV', filename, at, `${x.op} ${k} bakes a secret value into the image.`));
      }
    }
  }
  if (lastFrom && (!user || user.name === 'root' || user.name === '0')) {
    out.push(issue('DF-ROOT-USER', filename, user ? `line ${user.line}` : `line ${lastFrom}`, user ? `The final stage switches to USER ${user.name}.` : 'The final stage has no USER instruction, so the container runs as root.'));
  }
  return out;
}
