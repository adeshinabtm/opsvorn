import { describe, expect, it } from 'vitest';
import { collectAws } from '../src/security/posture/collectors/aws';
import { collectAzure } from '../src/security/posture/collectors/azure';
import { collectGcp } from '../src/security/posture/collectors/gcp';
import { normalizeKubernetes } from '../src/security/posture/collectors/kubernetes';
import { assessResource, findingRisk } from '../src/security/posture/enrich';
import { fakeAwsTransport, fakeAzureTransport, fakeGcpTransport, type FakeCall } from '../src/security/posture/fake';
import {
  AWS_FIXTURE_ACCOUNT,
  AWS_FIXTURE_REGIONS,
  AZURE_FIXTURE_SUBSCRIPTION,
  GCP_FIXTURE_PROJECT,
  K8S_FIXTURE_CLUSTER,
  awsFixture,
  azureFixture,
  fixtureCloudApi,
  gcpFixture,
  k8sFixture,
} from '../src/security/posture/fixtures';
import { BUILTIN_RULES, buildCatalog, evaluateRule } from '../src/security/posture/rules';
import type { CollectedResource } from '../src/security/posture/types';
import { decodeEntities, errorCode, parseXml, text } from '../src/security/posture/xml';

const NOW = Date.parse('2026-06-01T00:00:00Z');
const catalog = buildCatalog([], []);
const awsOpts = { regions: AWS_FIXTURE_REGIONS, accountName: 'acme-prod', now: NOW };

const countByType = (rs: CollectedResource[]) => rs.reduce<Record<string, number>>((m, r) => ((m[r.type] = (m[r.type] ?? 0) + 1), m), {});
const named = (rs: CollectedResource[], name: string) => {
  const r = rs.find((x) => x.name === name);
  if (!r) throw new Error(`no resource named ${name}`);
  return r;
};
/** Ids of the built-in rules the resource fails. */
const failing = (r: CollectedResource) =>
  (catalog.byType.get(r.type) ?? [])
    .filter((rule) => evaluateRule(rule, r, { now: NOW })?.pass === false)
    .map((rule) => rule.id)
    .sort();

describe('AWS collector over the fake transport', () => {
  it('reads the account through the query, JSON and REST XML APIs', async () => {
    const res = await collectAws(fakeAwsTransport(awsFixture(NOW)), awsOpts);
    expect(res.errors).toEqual([]);
    expect(res.incompleteTypes).toEqual([]);
    expect(res.externalId).toBe(AWS_FIXTURE_ACCOUNT);
    expect(res.resources).toHaveLength(220);
    expect(countByType(res.resources)).toEqual({
      'aws.account': 1,
      'aws.region': 2,
      'aws.iam.user': 10,
      'aws.iam.role': 23,
      'aws.iam.group': 2,
      'aws.iam.policy': 4,
      'aws.s3.bucket': 29,
      'aws.ec2.security-group': 17,
      'aws.ec2.instance': 29,
      'aws.ec2.volume': 29,
      'aws.ec2.snapshot': 15,
      'aws.ec2.vpc': 4,
      'aws.rds.instance': 6,
      'aws.elb.load-balancer': 6,
      'aws.cloudtrail.trail': 2,
      'aws.kms.key': 15,
      'aws.lambda.function': 25,
      'aws.eks.cluster': 1,
    });
    expect(new Set(res.resources.map((r) => r.resourceId)).size).toBe(res.resources.length);

    const account = named(res.resources, 'acme-prod');
    expect(account.resourceId).toBe(`arn:aws:iam::${AWS_FIXTURE_ACCOUNT}:root`);
    expect(account.config).toMatchObject({ root: { mfaEnabled: false, accessKeys: 0 }, passwordPolicy: { minimumLength: 14 } });

    const pii = named(res.resources, 'acme-customer-pii-exports');
    expect(pii.tags).toMatchObject({ env: 'production', service: 'checkout', 'data-classification': 'pii' });
    expect(pii.config).toMatchObject({ public: true, policyPublic: true, publicActions: ['s3:GetObject'], encryption: { enabled: true } });
    expect(pii.relationships.map((r) => r.type)).toContain('logs-to');

    const bastion = res.resources.find((r) => r.name.startsWith('bastion-sg ('))!;
    expect(bastion.config).toMatchObject({ groupName: 'bastion-sg', ingress: [{ protocol: 'tcp', fromPort: 22, toPort: 22, source: '0.0.0.0/0', world: true }] });

    const etl = named(res.resources, 'legacy-etl');
    expect(etl.config).toMatchObject({ mfaEnabled: false, accessKeys: [{ active: true, createdAt: '2025-01-17T00:00:00.000Z' }] });
  });

  it('follows pagination markers to the same inventory', async () => {
    const small: FakeCall[] = [];
    const large: FakeCall[] = [];
    const a = await collectAws(fakeAwsTransport(awsFixture(NOW), { pageSize: 7, log: small }), awsOpts);
    const b = await collectAws(fakeAwsTransport(awsFixture(NOW), { pageSize: 1000, log: large }), awsOpts);
    expect(a.resources.map((r) => r.resourceId).sort()).toEqual(b.resources.map((r) => r.resourceId).sort());
    expect(small.length).toBeGreaterThan(large.length);
    // Every bucket's detail is read with REST sub-resource calls.
    expect(large).toContainEqual({ service: 's3', region: 'us-east-1', op: 'GET /acme-customer-pii-exports?policy' });
  });

  it('records a failed API area, marks its types incomplete and carries on', async () => {
    const res = await collectAws(
      fakeAwsTransport(awsFixture(NOW), {
        fail: (c) =>
          c.service === 'ec2' && c.region === 'eu-west-1' && c.op === 'DescribeInstances'
            ? { status: 403, code: 'UnauthorizedOperation' }
            : c.service === 's3' && c.op === 'GET /acme-customer-pii-exports?policy'
              ? 500
              : null,
      }),
      awsOpts,
    );
    expect(res.errors).toEqual([
      { scope: 's3:acme-customer-pii-exports', message: expect.stringContaining('InternalFailure') },
      { scope: 'ec2:eu-west-1:instances', message: expect.stringContaining('UnauthorizedOperation') },
    ]);
    expect(res.incompleteTypes.sort()).toEqual(['aws.ec2.instance', 'aws.s3.bucket']);
    expect(res.resources.find((r) => r.name === 'acme-customer-pii-exports')).toBeUndefined();
    expect(countByType(res.resources)['aws.s3.bucket']).toBe(28);
    expect(countByType(res.resources)['aws.iam.role']).toBe(23);
  });

  it('stops when the scan is aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(collectAws(fakeAwsTransport(awsFixture(NOW)), { ...awsOpts, signal: ac.signal })).rejects.toThrow();
  });
});

describe('GCP and Azure collectors over the fake transports', () => {
  it('reads a GCP project', async () => {
    const res = await collectGcp(fakeGcpTransport(gcpFixture(NOW), { pageSize: 2 }), { projects: [GCP_FIXTURE_PROJECT], now: NOW });
    expect(res.errors).toEqual([]);
    expect(countByType(res.resources)).toEqual({
      'gcp.project': 1,
      'gcp.iam.service-account': 4,
      'gcp.iam.member': 5,
      'gcp.storage.bucket': 7,
      'gcp.compute.firewall': 4,
      'gcp.compute.instance': 6,
      'gcp.sql.instance': 2,
    });
    expect(named(res.resources, 'acme-analytics-public-reports').config).toMatchObject({ public: true, publicMembers: ['allUsers'] });
  });

  it('marks GCP firewalls incomplete when listing them is denied', async () => {
    const res = await collectGcp(fakeGcpTransport(gcpFixture(NOW), { fail: (c) => (c.op.includes('/firewalls') ? 403 : null) }), { projects: [GCP_FIXTURE_PROJECT], now: NOW });
    expect(res.errors).toEqual([{ scope: `${GCP_FIXTURE_PROJECT}:firewalls`, message: expect.stringContaining('/firewalls') }]);
    expect(res.incompleteTypes).toEqual(['gcp.compute.firewall']);
    expect(res.resources).toHaveLength(25);
  });

  it('reads an Azure subscription', async () => {
    const res = await collectAzure(fakeAzureTransport(azureFixture(), { pageSize: 2 }), { subscriptionId: AZURE_FIXTURE_SUBSCRIPTION });
    expect(res.errors).toEqual([]);
    expect(countByType(res.resources)).toEqual({
      'azure.subscription': 1,
      'azure.rbac.principal': 9,
      'azure.rbac.role': 1,
      'azure.storage.account': 4,
      'azure.network.nsg': 3,
      'azure.sql.server': 2,
      'azure.keyvault.vault': 3,
      'azure.compute.vm': 5,
      'azure.compute.disk': 5,
    });
    expect(named(res.resources, 'acmecorpbackups').config).toMatchObject({ allowBlobPublicAccess: true });
  });

  it('marks Azure key vaults incomplete on AuthorizationFailed', async () => {
    const res = await collectAzure(
      fakeAzureTransport(azureFixture(), { fail: (c) => (c.op.includes('Microsoft.KeyVault') ? { status: 403, code: 'AuthorizationFailed' } : null) }),
      { subscriptionId: AZURE_FIXTURE_SUBSCRIPTION },
    );
    expect(res.errors).toEqual([{ scope: 'keyvault:vaults', message: expect.stringContaining('AuthorizationFailed') }]);
    expect(res.incompleteTypes).toEqual(['azure.keyvault.vault']);
    expect(res.resources).toHaveLength(30);
  });
});

describe('Kubernetes normalization', () => {
  it('maps workloads, RBAC, service accounts and services', async () => {
    const source = fixtureCloudApi('k8s:prod-eks', NOW)!.kubernetes!.source;
    const objects = await source.objects({} as never, K8S_FIXTURE_CLUSTER);
    const rs = normalizeKubernetes(objects, { cluster: K8S_FIXTURE_CLUSTER });
    expect(rs).toEqual(normalizeKubernetes(k8sFixture(NOW), { cluster: K8S_FIXTURE_CLUSTER }));
    expect(countByType(rs)).toEqual({
      'k8s.workload': 10,
      'k8s.namespace': 7,
      'k8s.rbac.role': 7,
      'k8s.rbac.binding': 4,
      'k8s.service-account': 16,
      'k8s.service': 7,
      'k8s.ingress': 1,
    });
    expect(named(rs, 'legacy/log-shipper').resourceId).toBe(`k8s://${K8S_FIXTURE_CLUSTER}/DaemonSet/legacy/log-shipper`);
  });
});

describe('rules over collected resources', () => {
  it('flags the seeded misconfigurations on every provider', async () => {
    const aws = (await collectAws(fakeAwsTransport(awsFixture(NOW)), awsOpts)).resources;
    expect(failing(named(aws, 'acme-customer-pii-exports'))).toEqual(['aws-s3-block-public-access', 'aws-s3-public']);
    expect(failing(named(aws, 'acme-prod'))).toEqual(['aws-account-public-access-block', 'aws-root-hardware-mfa', 'aws-root-mfa']);
    expect(failing(aws.find((r) => r.name.startsWith('bastion-sg ('))!)).toEqual(['aws-sg-ssh-world']);
    expect(failing(named(aws, 'legacy-etl'))).toEqual(['aws-iam-user-admin', 'aws-iam-user-direct-policies', 'aws-iam-user-key-rotation']);

    const gcp = (await collectGcp(fakeGcpTransport(gcpFixture(NOW)), { projects: [GCP_FIXTURE_PROJECT], now: NOW })).resources;
    expect(failing(named(gcp, 'acme-analytics-public-reports'))).toEqual(['gcp-storage-public', 'gcp-storage-public-access-prevention']);

    const az = (await collectAzure(fakeAzureTransport(azureFixture()), { subscriptionId: AZURE_FIXTURE_SUBSCRIPTION })).resources;
    expect(failing(named(az, 'acmecorpbackups'))).toEqual(['az-storage-network-deny', 'az-storage-public-blob']);

    const k8s = normalizeKubernetes(k8sFixture(NOW), { cluster: K8S_FIXTURE_CLUSTER });
    expect(failing(named(k8s, 'legacy/log-shipper'))).toEqual(['k8s-host-path', 'k8s-privilege-escalation', 'k8s-privileged', 'k8s-run-as-root']);
  });

  it('every rule evaluates on every fixture resource without throwing', async () => {
    const all = [
      ...(await collectAws(fakeAwsTransport(awsFixture(NOW)), awsOpts)).resources,
      ...(await collectGcp(fakeGcpTransport(gcpFixture(NOW)), { projects: [GCP_FIXTURE_PROJECT], now: NOW })).resources,
      ...(await collectAzure(fakeAzureTransport(azureFixture()), { subscriptionId: AZURE_FIXTURE_SUBSCRIPTION })).resources,
      ...normalizeKubernetes(k8sFixture(NOW), { cluster: K8S_FIXTURE_CLUSTER }),
    ];
    const crashes: string[] = [];
    let evaluated = 0;
    for (const r of all)
      for (const rule of catalog.byType.get(r.type) ?? []) {
        evaluated++;
        evaluateRule(rule, r, { now: NOW }, (err) => crashes.push(`${rule.id} on ${r.resourceId}: ${String(err)}`));
      }
    expect(crashes).toEqual([]);
    expect(evaluated).toBeGreaterThan(1000);
    // Every built-in rule targets a type the fixtures contain.
    const types = new Set(all.map((r) => r.type));
    expect(BUILTIN_RULES.filter((r) => !types.has(r.resourceType)).map((r) => r.id)).toEqual([]);
  });
});

describe('risk context', () => {
  it('raises findings on exposed sensitive resources', async () => {
    const aws = (await collectAws(fakeAwsTransport(awsFixture(NOW)), awsOpts)).resources;
    const risk = assessResource(named(aws, 'acme-customer-pii-exports'));
    expect(risk).toMatchObject({ internetExposed: true, service: 'checkout', owner: 'payments' });
    expect(risk.factors.sort()).toEqual(['internet-exposed', 'production', 'sensitive-data']);
    expect(findingRisk('high', risk.factors)).toEqual({ severity: 'critical', riskScore: 90 });
    expect(findingRisk('high', ['production'])).toEqual({ severity: 'high', riskScore: 55 });
    expect(findingRisk('info', ['internet-exposed', 'sensitive-data']).severity).toBe('info');
  });
});

describe('XML reader', () => {
  it('parses namespaced documents, entities and error codes', () => {
    const doc = parseXml('<?xml version="1.0"?><R xmlns="https://x/"><a:B xmlns:a="y">1 &amp; 2 &lt;3&gt; &#65;&#x42;</a:B><C/></R>');
    expect(text(doc, 'R/B')).toBe('1 & 2 <3> AB');
    expect(text(doc, 'R/C')).toBe('');
    expect(text(doc, 'R/D')).toBeUndefined();
    expect(decodeEntities('&quot;&apos;')).toBe(`"'`);
    expect(errorCode('<ErrorResponse><Error><Code>Throttling</Code></Error></ErrorResponse>')).toBe('Throttling');
    expect(errorCode('<Response><Errors><Error><Code>UnauthorizedOperation</Code></Error></Errors></Response>')).toBe('UnauthorizedOperation');
  });
});
