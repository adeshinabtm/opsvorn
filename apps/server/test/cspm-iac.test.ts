import { describe, expect, it } from 'vitest';
import { demoTerraformPlan } from '../src/security/posture/fixtures/iac';
import { detectIacFormat, evaluateIac, scanPasses } from '../src/security/posture/iac';
import { buildCatalog } from '../src/security/posture/rules';

const NOW = Date.parse('2026-06-01T00:00:00Z');
const catalog = buildCatalog([], []);
const scan = (files: Array<{ path: string; content: string }>) => evaluateIac(files, catalog, NOW);
const hits = (res: ReturnType<typeof scan>) => res.findings.map((f) => `${f.ruleId} ${f.address}@${f.line ?? '-'}`);

interface PlanResource {
  type: string;
  name: string;
  values: Record<string, unknown>;
  unknown?: Record<string, unknown>;
  actions?: string[];
}

/** A `terraform show -json` plan; without `planned` only resource_changes are rendered. */
const tfPlan = (rs: PlanResource[], planned = true) =>
  JSON.stringify({
    format_version: '1.2',
    terraform_version: '1.7.5',
    ...(planned && {
      planned_values: {
        root_module: { resources: rs.map((r) => ({ address: `${r.type}.${r.name}`, mode: 'managed', type: r.type, name: r.name, values: r.values })) },
      },
    }),
    resource_changes: rs.map((r) => ({
      address: `${r.type}.${r.name}`,
      mode: 'managed',
      type: r.type,
      name: r.name,
      change: { actions: r.actions ?? ['create'], before: null, after: r.values, after_unknown: r.unknown ?? {} },
    })),
  });

const sshGroup: PlanResource = {
  type: 'aws_security_group',
  name: 'ssh',
  values: {
    name: 'ssh',
    description: 'ssh',
    ingress: [{ protocol: 'tcp', from_port: 22, to_port: 22, cidr_blocks: ['0.0.0.0/0'], ipv6_cidr_blocks: [], security_groups: [], self: false, prefix_list_ids: [], description: '' }],
    egress: [],
    tags: { team: 'platform' },
  },
};

const database = (storageEncrypted: boolean | undefined): PlanResource => ({
  type: 'aws_db_instance',
  name: 'reports',
  values: {
    identifier: 'reports-db',
    engine: 'postgres',
    instance_class: 'db.t3.micro',
    publicly_accessible: false,
    ...(storageEncrypted !== undefined && { storage_encrypted: storageEncrypted }),
    backup_retention_period: 7,
    deletion_protection: true,
    multi_az: true,
    iam_database_authentication_enabled: true,
  },
  unknown: storageEncrypted === undefined ? { storage_encrypted: true } : {},
});

const CFN_YAML = `AWSTemplateFormatVersion: '2010-09-09'
Resources:
  SshGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: !Sub 'ssh for \${AWS::StackName}'
      SecurityGroupIngress:
        - IpProtocol: tcp
          FromPort: 22
          ToPort: 22
          CidrIp: 0.0.0.0/0
  Reports:
    Type: AWS::RDS::DBInstance
    Properties:
      DBInstanceIdentifier: reports-db
      Engine: postgres
      DBInstanceClass: db.t3.micro
      StorageEncrypted: false
      PubliclyAccessible: !Ref Exposed
`;

const MANIFESTS = `# shop workloads
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: shop
spec:
  template:
    spec:
      containers:
        - name: api
          image: acme/api:1.4.2
          securityContext:
            privileged: true
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: dev-admin
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin }
subjects:
  - kind: User
    name: alice@example.com
`;

describe('Terraform plans', () => {
  it('scans the demo plan with the cloud rules', () => {
    const res = scan([{ path: 'plan.json', content: JSON.stringify(demoTerraformPlan()) }]);
    expect(res.formats).toEqual(['terraform-plan']);
    expect(res.errors).toEqual([]);
    expect(res.resourceCount).toBe(4);
    expect(res.findings.map((f) => [f.severity, f.ruleId, f.address])).toEqual([
      ['critical', 'aws-s3-public', 'aws_s3_bucket.exports'],
      ['high', 'aws-rds-encrypted', 'aws_db_instance.reports'],
      ['high', 'aws-sg-ssh-world', 'aws_security_group.bastion'],
      ['medium', 'aws-ec2-public-ip', 'aws_instance.bastion'],
      ['medium', 'aws-s3-block-public-access', 'aws_s3_bucket.exports'],
      ['medium', 'aws-s3-ssl-only', 'aws_s3_bucket.exports'],
    ]);
    const bucket = res.findings[0]!;
    expect(bucket.remediation.terraform).toBeTruthy();
    expect(bucket.frameworks.length).toBeGreaterThan(0);
    expect(res.resources.find((r) => r.address === 'aws_s3_bucket.exports')).toMatchObject({ type: 'aws_s3_bucket', resourceType: 'aws.s3.bucket', findings: 3 });
  });

  it('skips checks on values known only after apply', () => {
    expect(hits(scan([{ path: 'plan.json', content: tfPlan([database(false)]) }]))).toEqual(['aws-rds-encrypted aws_db_instance.reports@-']);
    const unknown = scan([{ path: 'plan.json', content: tfPlan([database(undefined)]) }]);
    expect(unknown.findings).toEqual([]);
    expect(unknown.passedChecks).toBeGreaterThan(0);
  });

  it('reads plans without planned_values and ignores resources being destroyed', () => {
    expect(hits(scan([{ path: 'plan.json', content: tfPlan([sshGroup], false) }]))).toEqual(['aws-sg-ssh-world aws_security_group.ssh@-']);
    const destroyed = scan([{ path: 'plan.json', content: tfPlan([{ ...sshGroup, actions: ['delete'] }], false) }]);
    expect(destroyed.resourceCount).toBe(0);
    expect(destroyed.findings).toEqual([]);
  });
});

describe('CloudFormation and Kubernetes', () => {
  it('maps YAML templates with intrinsic tags and reports source lines', () => {
    const res = scan([{ path: 'infra/stack.yaml', content: CFN_YAML }]);
    expect(res.formats).toEqual(['cloudformation']);
    expect(res.errors).toEqual([]);
    expect(hits(res)).toEqual([
      'aws-sg-ssh-world SshGroup@3',
      'aws-rds-encrypted Reports@12',
      'aws-rds-backups Reports@12',
      'aws-rds-deletion-protection Reports@12',
      'aws-rds-iam-auth Reports@12',
      'aws-rds-multi-az Reports@12',
    ]);
    // PubliclyAccessible comes from an unresolved parameter, so aws-rds-public is not decided.
    expect(res.findings.some((f) => f.ruleId === 'aws-rds-public')).toBe(false);
  });

  it('reports the same rule for a JSON template as for the equivalent plan', () => {
    const template = JSON.stringify(
      { AWSTemplateFormatVersion: '2010-09-09', Resources: { SshGroup: { Type: 'AWS::EC2::SecurityGroup', Properties: { GroupDescription: 'ssh', SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' }] } } } },
      null,
      2,
    );
    expect(hits(scan([{ path: 'stack.json', content: template }]))).toEqual(['aws-sg-ssh-world SshGroup@4']);
    expect(scan([{ path: 'plan.json', content: tfPlan([sshGroup]) }]).findings.map((f) => f.ruleId)).toEqual(['aws-sg-ssh-world']);
  });

  it('scans multi-document manifests with per-document lines', () => {
    const res = scan([{ path: 'k8s/app.yaml', content: MANIFESTS }]);
    expect(res.formats).toEqual(['kubernetes']);
    expect(res.resourceCount).toBe(2);
    const byRule = new Map(res.findings.map((f) => [f.ruleId, f]));
    expect(byRule.get('k8s-privileged')).toMatchObject({ severity: 'critical', address: 'Deployment/shop/api', line: 2 });
    expect(byRule.get('k8s-binding-cluster-admin')).toMatchObject({ severity: 'high', address: 'ClusterRoleBinding/dev-admin', line: 16 });
    expect(byRule.has('k8s-latest-tag')).toBe(false);
  });

  it('explains unscannable input instead of failing', () => {
    const res = scan([
      { path: 'main.tf', content: 'resource "aws_s3_bucket" "x" {}' },
      { path: 'bad.json', content: '{ nope' },
      { path: 'notes.yaml', content: 'hello: world' },
    ]);
    expect(res.findings).toEqual([]);
    expect(res.errors).toEqual([
      expect.stringMatching(/^main\.tf: Terraform source is not scanned; submit the plan/),
      expect.stringMatching(/^bad\.json: unrecognized format/),
      expect.stringMatching(/^notes\.yaml: unrecognized format/),
    ]);
  });

  it('detects formats from content', () => {
    expect(detectIacFormat({ path: 'x', content: CFN_YAML })).toBe('cloudformation');
    expect(detectIacFormat({ path: 'x', content: MANIFESTS })).toBe('kubernetes');
    expect(detectIacFormat({ path: 'x', content: tfPlan([sshGroup]) })).toBe('terraform-plan');
    expect(detectIacFormat({ path: 'x', content: 'a: b' })).toBeNull();
  });
});

describe('CI gate', () => {
  it('fails at or above the threshold', () => {
    expect(scanPasses([{ severity: 'high' }], 'high')).toBe(false);
    expect(scanPasses([{ severity: 'critical' }], 'high')).toBe(false);
    expect(scanPasses([{ severity: 'medium' }], 'high')).toBe(true);
    expect(scanPasses([{ severity: 'critical' }], 'none')).toBe(true);
    expect(scanPasses([{ severity: 'info' }], 'info')).toBe(false);
    expect(scanPasses([], 'info')).toBe(true);
  });
});
