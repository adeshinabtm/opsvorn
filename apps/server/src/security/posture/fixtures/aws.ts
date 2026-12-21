// The "acme-prod" AWS account: a realistic production account with a mostly clean estate and a handful of
// classic misconfigurations (root without MFA, a public PII bucket, SSH open to the world, a stale admin
// key, …). Served through the AWS fake for the demo, fixture-backed accounts and the tests.

import {
  hexId,
  type FakeAwsModel,
  type FakeBucket,
  type FakeDatabase,
  type FakeFunction,
  type FakeIamRole,
  type FakeIamUser,
  type FakeInstance,
  type FakeKey,
  type FakeLoadBalancer,
  type FakeManagedPolicy,
  type FakeSecurityGroup,
  type FakeSnapshot,
  type FakeVolume,
  type PolicyDoc,
} from '../fake';

export const AWS_FIXTURE_ACCOUNT = '111122223333';
export const AWS_FIXTURE_REGIONS = ['us-east-1', 'eu-west-1'];

const DAY = 86_400_000;
const ACCT = AWS_FIXTURE_ACCOUNT;

type Stmt = Record<string, unknown>;
const doc = (...Statement: Stmt[]): PolicyDoc => ({ Version: '2012-10-17', Statement });
const allow = (Action: string | string[], Resource: string | string[] = '*', extra: Stmt = {}): Stmt => ({ Effect: 'Allow', Action, Resource, ...extra });
const trustService = (service: string): PolicyDoc => doc({ Effect: 'Allow', Principal: { Service: service }, Action: 'sts:AssumeRole' });
const trustAccount = (account: string, condition?: Record<string, unknown>): PolicyDoc =>
  doc({ Effect: 'Allow', Principal: { AWS: `arn:aws:iam::${account}:root` }, Action: 'sts:AssumeRole', ...(condition ? { Condition: condition } : {}) });
const MFA = { Bool: { 'aws:MultiFactorAuthPresent': 'true' } };

const PAB_ON = { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true };
const sslOnly = (bucket: string): Stmt => ({
  Sid: 'DenyInsecureTransport',
  Effect: 'Deny',
  Principal: '*',
  Action: 's3:*',
  Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`],
  Condition: { Bool: { 'aws:SecureTransport': 'false' } },
});

const awsPolicy = (name: string, path = '/') => `arn:aws:iam::aws:policy${path}${name}`;
const customerPolicy = (name: string) => `arn:aws:iam::${ACCT}:policy/${name}`;
const accessKeyId = (seed: string) => `AKIA${hexId(`key:${seed}`, 16).toUpperCase()}`;
const keyId = (region: string, alias: string) => {
  const h = hexId(`kms:${region}:${alias}`, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
const kmsArn = (region: string, alias: string) => `arn:aws:kms:${region}:${ACCT}:key/${keyId(region, alias)}`;

const ADMIN = awsPolicy('AdministratorAccess');
const READ_ONLY = awsPolicy('ReadOnlyAccess');
const SECURITY_AUDIT = awsPolicy('SecurityAudit');
const SUPPORT = awsPolicy('AWSSupportAccess');
const EKS_CLUSTER = awsPolicy('AmazonEKSClusterPolicy');
const EKS_WORKER = awsPolicy('AmazonEKSWorkerNodePolicy');
const ECR_READ = awsPolicy('AmazonEC2ContainerRegistryReadOnly');
const EKS_CNI = awsPolicy('AmazonEKS_CNI_Policy');
const LAMBDA_BASIC = awsPolicy('AWSLambdaBasicExecutionRole', '/service-role/');

/** AWS managed policies the account uses (abbreviated to the parts the analysis reads). */
const AWS_MANAGED: FakeManagedPolicy[] = [
  { arn: ADMIN, name: 'AdministratorAccess', created: '2015-02-06T18:39:46Z', doc: doc(allow('*')) },
  {
    arn: READ_ONLY,
    name: 'ReadOnlyAccess',
    created: '2015-02-06T18:39:48Z',
    doc: doc(allow(['cloudwatch:Describe*', 'cloudwatch:Get*', 'ec2:Describe*', 'eks:Describe*', 'eks:List*', 'lambda:Get*', 'lambda:List*', 'logs:Get*', 'rds:Describe*', 's3:Get*', 's3:List*'])),
  },
  {
    arn: SECURITY_AUDIT,
    name: 'SecurityAudit',
    created: '2015-02-06T18:41:01Z',
    doc: doc(allow(['cloudtrail:DescribeTrails', 'cloudtrail:GetTrailStatus', 'config:Describe*', 'ec2:Describe*', 'iam:GenerateCredentialReport', 'iam:Get*', 'iam:List*', 'kms:Describe*', 'kms:List*', 's3:GetBucket*', 's3:ListAllMyBuckets'])),
  },
  { arn: SUPPORT, name: 'AWSSupportAccess', created: '2015-02-06T18:41:11Z', doc: doc(allow('support:*')) },
  {
    arn: EKS_CLUSTER,
    name: 'AmazonEKSClusterPolicy',
    created: '2018-05-27T21:06:14Z',
    doc: doc(allow(['autoscaling:DescribeAutoScalingGroups', 'ec2:CreateTags', 'ec2:Describe*', 'elasticloadbalancing:Describe*', 'kms:DescribeKey'])),
  },
  {
    arn: EKS_WORKER,
    name: 'AmazonEKSWorkerNodePolicy',
    created: '2018-05-27T21:09:01Z',
    doc: doc(allow(['ec2:DescribeInstances', 'ec2:DescribeRouteTables', 'ec2:DescribeSecurityGroups', 'ec2:DescribeSubnets', 'ec2:DescribeVolumes', 'ec2:DescribeVpcs', 'eks:DescribeCluster'])),
  },
  {
    arn: ECR_READ,
    name: 'AmazonEC2ContainerRegistryReadOnly',
    created: '2015-12-21T17:06:48Z',
    doc: doc(allow(['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:DescribeRepositories', 'ecr:GetAuthorizationToken', 'ecr:GetDownloadUrlForLayer', 'ecr:ListImages'])),
  },
  {
    arn: EKS_CNI,
    name: 'AmazonEKS_CNI_Policy',
    created: '2018-05-27T21:07:42Z',
    doc: doc(allow(['ec2:AssignPrivateIpAddresses', 'ec2:AttachNetworkInterface', 'ec2:CreateNetworkInterface', 'ec2:DeleteNetworkInterface', 'ec2:DescribeInstances', 'ec2:DescribeNetworkInterfaces', 'ec2:ModifyNetworkInterfaceAttribute'])),
  },
  { arn: LAMBDA_BASIC, name: 'AWSLambdaBasicExecutionRole', path: '/service-role/', created: '2015-04-09T15:03:43Z', doc: doc(allow(['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'])) },
  {
    arn: awsPolicy('AWSSupportServiceRolePolicy', '/aws-service-role/'),
    name: 'AWSSupportServiceRolePolicy',
    path: '/aws-service-role/',
    created: '2018-04-19T18:04:44Z',
    doc: doc(allow(['ec2:DescribeInstances', 'iam:GetAccountSummary', 's3:GetBucketLocation', 'trustedadvisor:Describe*'])),
  },
  {
    arn: awsPolicy('AmazonGuardDutyServiceRolePolicy', '/aws-service-role/'),
    name: 'AmazonGuardDutyServiceRolePolicy',
    path: '/aws-service-role/',
    created: '2017-11-28T20:12:59Z',
    doc: doc(allow(['ec2:DescribeInstances', 'ec2:DescribeImages', 'ec2:DescribeVpcEndpoints', 'organizations:DescribeAccount'])),
  },
  {
    arn: awsPolicy('AWSConfigServiceRolePolicy', '/aws-service-role/'),
    name: 'AWSConfigServiceRolePolicy',
    path: '/aws-service-role/',
    created: '2018-05-30T23:31:46Z',
    doc: doc(allow(['config:Put*', 'ec2:Describe*', 'iam:GetRole', 'iam:ListRoles', 's3:GetBucketPolicy'])),
  },
];

export function awsFixture(now: number): FakeAwsModel {
  const ago = (days: number) => new Date(now - days * DAY).toISOString();
  const US = 'us-east-1';
  const EU = 'eu-west-1';

  // ---------------------------------------------------------------- IAM
  const policies: FakeManagedPolicy[] = [
    ...AWS_MANAGED,
    { arn: customerPolicy('break-glass-admin'), name: 'break-glass-admin', created: ago(1300), doc: doc(allow('*')) },
    {
      arn: customerPolicy('app-runtime'),
      name: 'app-runtime',
      created: ago(700),
      doc: doc(
        allow(['s3:GetObject', 's3:PutObject'], ['arn:aws:s3:::acme-app-uploads/*', 'arn:aws:s3:::acme-app-static/*']),
        allow(['sqs:SendMessage', 'sqs:ReceiveMessage', 'sqs:DeleteMessage'], `arn:aws:sqs:*:${ACCT}:acme-*`),
        allow('secretsmanager:GetSecretValue', `arn:aws:secretsmanager:*:${ACCT}:secret:app/*`),
        allow('kms:Decrypt', `arn:aws:kms:*:${ACCT}:key/*`),
      ),
    },
    {
      arn: customerPolicy('deploy-artifacts'),
      name: 'deploy-artifacts',
      created: ago(650),
      doc: doc(
        allow(['s3:GetObject', 's3:PutObject', 's3:ListBucket'], ['arn:aws:s3:::acme-build-artifacts', 'arn:aws:s3:::acme-build-artifacts/*']),
        allow(['ecr:BatchCheckLayerAvailability', 'ecr:CompleteLayerUpload', 'ecr:GetAuthorizationToken', 'ecr:InitiateLayerUpload', 'ecr:PutImage', 'ecr:UploadLayerPart']),
      ),
    },
    {
      arn: customerPolicy('lambda-data-access'),
      name: 'lambda-data-access',
      created: ago(600),
      doc: doc(
        allow(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'], `arn:aws:dynamodb:*:${ACCT}:table/acme-*`),
        allow(['s3:GetObject', 's3:PutObject'], 'arn:aws:s3:::acme-reports/*'),
        allow('secretsmanager:GetSecretValue', `arn:aws:secretsmanager:*:${ACCT}:secret:lambda/*`),
      ),
    },
  ];

  const developer = (name: string, i: number, team: string): FakeIamUser => ({
    name,
    created: ago(380 + i * 41),
    groups: ['developers'],
    console: { lastUsed: ago(1 + (i % 4)), changed: ago(40 + i * 3) },
    mfa: true,
    keys: i % 2 === 0 ? [{ id: accessKeyId(name), active: true, created: ago(12 + i * 6), lastUsed: ago(1 + (i % 3)) }] : [],
    tags: { team },
  });

  const users: FakeIamUser[] = [
    developer('amelia.chen', 0, 'storefront'),
    developer('dev.patel', 1, 'payments'),
    developer('jonas.weber', 2, 'search'),
    developer('sofia.martins', 3, 'checkout'),
    developer('kwame.mensah', 4, 'platform'),
    developer('lena.novak', 5, 'data'),
    // Left the company; the console password still works.
    { name: 'mallory.old', created: ago(900), groups: ['developers'], console: { lastUsed: ago(75), changed: ago(400) }, mfa: false, keys: [], tags: { team: 'storefront' } },
    // A 2019-era ETL job with full admin and a key that was never rotated.
    {
      name: 'legacy-etl',
      created: ago(1500),
      managed: [ADMIN],
      keys: [{ id: accessKeyId('legacy-etl'), active: true, created: ago(500), lastUsed: ago(2) }],
      tags: { team: 'data', purpose: 'nightly-export' },
    },
    {
      name: 'terraform-bot',
      created: ago(220),
      inline: {
        'provision-instances': doc(allow(['ec2:Describe*', 'ec2:RunInstances', 'ec2:CreateTags']), allow('iam:PassRole', `arn:aws:iam::${ACCT}:role/app-*`)),
      },
      keys: [{ id: accessKeyId('terraform-bot'), active: true, created: ago(30), lastUsed: ago(1) }],
      tags: { team: 'platform' },
    },
    {
      name: 'ci-deployer',
      created: ago(300),
      groups: ['deployers'],
      keys: [
        { id: accessKeyId('ci-deployer-1'), active: true, created: ago(41), lastUsed: ago(1) },
        { id: accessKeyId('ci-deployer-2'), active: true, created: ago(9), lastUsed: ago(0.5) },
      ],
      tags: { team: 'platform' },
    },
  ];

  const groups = [
    { name: 'developers', created: ago(1200), managed: [READ_ONLY] },
    { name: 'deployers', created: ago(700), managed: [customerPolicy('deploy-artifacts')] },
  ];

  const lambdaRole = (name: string, days: number): FakeIamRole => ({
    name,
    path: '/service-role/',
    created: ago(days),
    trust: trustService('lambda.amazonaws.com'),
    managed: [LAMBDA_BASIC, customerPolicy('lambda-data-access')],
    lastUsed: ago(0.2),
  });
  const LAMBDA_ROLES = ['orders-api-role', 'payments-webhook-role', 'search-indexer-role', 'notifications-role', 'image-resize-role', 'audit-forwarder-role', 'report-export-role', 'thumbnailer-role'];

  const roles: FakeIamRole[] = [
    // Anyone on the internet can assume it: a leftover from an SSO proof of concept.
    { name: 'legacy-sso-bridge', created: ago(1100), trust: doc({ Effect: 'Allow', Principal: { AWS: '*' }, Action: 'sts:AssumeRole' }), managed: [READ_ONLY], lastUsed: ago(3) },
    { name: 'vendor-audit-role', created: ago(500), trust: trustAccount('999988887777'), managed: [SECURITY_AUDIT], lastUsed: ago(5), tags: { vendor: 'auditco' } },
    {
      name: 'partner-billing-role',
      created: ago(450),
      trust: trustAccount('777766665555', { StringEquals: { 'sts:ExternalId': 'acme-billing-7f3a9c' } }),
      inline: { 'billing-read': doc(allow(['ce:Get*', 'cur:DescribeReportDefinitions'])) },
      lastUsed: ago(1),
    },
    { name: 'bastion-role', created: ago(800), trust: trustService('ec2.amazonaws.com'), managed: [ADMIN], instanceProfile: true, lastUsed: ago(1), tags: { team: 'platform' } },
    {
      name: 'ci-deploy-role',
      created: ago(400),
      trust: doc({
        Effect: 'Allow',
        Principal: { Federated: `arn:aws:iam::${ACCT}:oidc-provider/token.actions.githubusercontent.com` },
        Action: 'sts:AssumeRoleWithWebIdentity',
        Condition: { StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com' }, StringLike: { 'token.actions.githubusercontent.com:sub': 'repo:acme/*:ref:refs/heads/main' } },
      }),
      managed: [customerPolicy('deploy-artifacts')],
      inline: { 'manage-app-policies': doc(allow(['iam:CreatePolicyVersion', 'iam:GetPolicy', 'iam:GetPolicyVersion'], `arn:aws:iam::${ACCT}:policy/app-*`)) },
      lastUsed: ago(0.3),
    },
    { name: 'old-admin-role', created: ago(1300), trust: trustAccount(ACCT, MFA), managed: [customerPolicy('break-glass-admin')], lastUsed: ago(200) },
    { name: 'support-access-role', created: ago(1000), trust: trustAccount(ACCT, MFA), managed: [SUPPORT], lastUsed: ago(30) },
    { name: 'eks-cluster-role', created: ago(600), trust: trustService('eks.amazonaws.com'), managed: [EKS_CLUSTER], lastUsed: ago(0.1) },
    { name: 'eks-node-role', created: ago(600), trust: trustService('ec2.amazonaws.com'), managed: [EKS_WORKER, ECR_READ, EKS_CNI], instanceProfile: true, lastUsed: ago(0.1) },
    { name: 'app-instance-role', created: ago(700), trust: trustService('ec2.amazonaws.com'), managed: [customerPolicy('app-runtime')], instanceProfile: true, lastUsed: ago(0.1) },
    { name: 'eu-app-instance-role', created: ago(420), trust: trustService('ec2.amazonaws.com'), managed: [customerPolicy('app-runtime')], instanceProfile: true, lastUsed: ago(0.1) },
    { name: 'data-pipeline-role', created: ago(380), trust: trustService('states.amazonaws.com'), managed: [customerPolicy('lambda-data-access')], lastUsed: ago(0.5) },
    ...LAMBDA_ROLES.map((name, i) => lambdaRole(name, 300 + i * 20)),
    {
      name: 'AWSServiceRoleForSupport',
      path: '/aws-service-role/support.amazonaws.com/',
      created: ago(1400),
      trust: trustService('support.amazonaws.com'),
      managed: [awsPolicy('AWSSupportServiceRolePolicy', '/aws-service-role/')],
      lastUsed: ago(7),
    },
    {
      name: 'AWSServiceRoleForAmazonGuardDuty',
      path: '/aws-service-role/guardduty.amazonaws.com/',
      created: ago(900),
      trust: trustService('guardduty.amazonaws.com'),
      managed: [awsPolicy('AmazonGuardDutyServiceRolePolicy', '/aws-service-role/')],
      lastUsed: ago(0.1),
    },
    {
      name: 'AWSServiceRoleForConfig',
      path: '/aws-service-role/config.amazonaws.com/',
      created: ago(900),
      trust: trustService('config.amazonaws.com'),
      managed: [awsPolicy('AWSConfigServiceRolePolicy', '/aws-service-role/')],
      lastUsed: ago(0.1),
    },
  ];

  // ---------------------------------------------------------------- S3
  const accessLogs = (region: string) => (region === US ? 'acme-s3-access-logs' : 'acme-eu-s3-access-logs');
  const bucket = (name: string, region: string, tags: Record<string, string>, extra: Partial<FakeBucket> = {}, statements: Stmt[] = []): FakeBucket => ({
    name,
    region,
    created: ago(200 + (parseInt(hexId(name, 4), 16) % 900)),
    publicAccessBlock: PAB_ON,
    policy: doc(...statements, sslOnly(name)),
    encryption: { algorithm: 'aws:kms', keyId: kmsArn(region, region === US ? 's3-default' : 'eu-s3-default'), bucketKey: true },
    versioning: { status: 'Enabled', mfaDelete: true },
    logging: accessLogs(region),
    ownership: 'BucketOwnerEnforced',
    ...extra,
    tags: { env: 'production', ...tags },
  });
  const serviceWrite = (name: string, service: string): Stmt => ({
    Sid: `Allow${service.split('.')[0]}`,
    Effect: 'Allow',
    Principal: { Service: service },
    Action: 's3:PutObject',
    Resource: `arn:aws:s3:::${name}/*`,
    Condition: { StringEquals: { 'aws:SourceAccount': ACCT } },
  });

  const buckets: FakeBucket[] = [
    // A one-off export shared with a partner over a public URL. It holds customer PII.
    bucket(
      'acme-customer-pii-exports',
      US,
      { service: 'checkout', team: 'payments', 'data-classification': 'pii' },
      { publicAccessBlock: null },
      [{ Sid: 'PartnerDownload', Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::acme-customer-pii-exports/*' }],
    ),
    bucket('acme-marketing-assets', US, { team: 'marketing' }, { publicAccessBlock: null }, [
      { Sid: 'PublicRead', Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::acme-marketing-assets/*' },
    ]),
    bucket('acme-db-backups', US, { team: 'platform', 'data-classification': 'internal' }, {}, [
      {
        Sid: 'DrAccountRestore',
        Effect: 'Allow',
        Principal: { AWS: 'arn:aws:iam::444455556666:root' },
        Action: ['s3:GetObject', 's3:ListBucket'],
        Resource: ['arn:aws:s3:::acme-db-backups', 'arn:aws:s3:::acme-db-backups/*'],
      },
    ]),
    bucket('acme-build-cache', US, { team: 'platform' }),
    bucket('acme-s3-access-logs', US, { team: 'security' }, { logging: 'acme-audit-archive' }, [serviceWrite('acme-s3-access-logs', 'logging.s3.amazonaws.com')]),
    bucket('acme-cloudtrail-logs', US, { team: 'security' }, {}, [serviceWrite('acme-cloudtrail-logs', 'cloudtrail.amazonaws.com')]),
    bucket('acme-audit-archive', US, { team: 'security' }, {}, [serviceWrite('acme-audit-archive', 'cloudtrail.amazonaws.com')]),
    bucket('acme-elb-logs', US, { team: 'platform' }, {}, [serviceWrite('acme-elb-logs', 'logdelivery.elasticloadbalancing.amazonaws.com')]),
    bucket('acme-vpc-flow-logs', US, { team: 'security' }, {}, [serviceWrite('acme-vpc-flow-logs', 'delivery.logs.amazonaws.com')]),
    bucket('acme-terraform-state', US, { team: 'platform' }),
    bucket('acme-build-artifacts', US, { team: 'platform' }),
    bucket('acme-lambda-artifacts', US, { team: 'platform' }),
    bucket('acme-app-uploads', US, { service: 'storefront', team: 'storefront' }),
    bucket('acme-app-static', US, { service: 'storefront', team: 'storefront' }),
    bucket('acme-checkout-receipts', US, { service: 'checkout', team: 'checkout' }),
    bucket('acme-payments-settlements', US, { service: 'payments', team: 'payments' }),
    bucket('acme-search-snapshots', US, { service: 'search', team: 'search' }),
    bucket('acme-reports', US, { team: 'data' }),
    bucket('acme-invoices', US, { team: 'payments' }),
    bucket('acme-data-lake-raw', US, { team: 'data' }),
    bucket('acme-data-lake-curated', US, { team: 'data' }),
    bucket('acme-athena-results', US, { team: 'data' }),
    bucket('acme-ml-models', US, { service: 'ai-assistants', team: 'ml' }),
    bucket('acme-config-snapshots', US, { team: 'security' }, {}, [serviceWrite('acme-config-snapshots', 'config.amazonaws.com')]),
    bucket('acme-email-templates', US, { team: 'growth' }),
    bucket('acme-eu-s3-access-logs', EU, { team: 'security' }, { logging: 'acme-eu-reports' }, [serviceWrite('acme-eu-s3-access-logs', 'logging.s3.amazonaws.com')]),
    bucket('acme-eu-app-uploads', EU, { service: 'storefront', team: 'storefront' }),
    bucket('acme-eu-reports', EU, { team: 'data' }),
    bucket('acme-eu-data-lake', EU, { team: 'data' }),
  ];

  // ---------------------------------------------------------------- us-east-1 network & compute
  const vpcProd = `vpc-${hexId('vpc-prod', 17)}`;
  const vpcShared = `vpc-${hexId('vpc-shared', 17)}`;
  const sg = (name: string) => `sg-${hexId(`sg:${name}`, 17)}`;
  const world = (from: number, to = from) => ({ protocol: 'tcp', from, to, cidrs: ['0.0.0.0/0'], cidrs6: ['::/0'] });
  const usGroups: FakeSecurityGroup[] = [
    { id: sg('us-default-prod'), name: 'default', vpcId: vpcProd, description: 'default VPC security group', ingress: [], egress: [] },
    { id: sg('us-default-shared'), name: 'default', vpcId: vpcShared, description: 'default VPC security group', ingress: [], egress: [] },
    { id: sg('bastion-sg'), name: 'bastion-sg', vpcId: vpcProd, description: 'SSH to the bastion host', ingress: [{ protocol: 'tcp', from: 22, to: 22, cidrs: ['0.0.0.0/0'] }], tags: { team: 'platform' } },
    { id: sg('web-alb-sg'), name: 'web-alb-sg', vpcId: vpcProd, description: 'Public web load balancers', ingress: [world(80), world(443)] },
    { id: sg('legacy-web-sg'), name: 'legacy-web-sg', vpcId: vpcProd, description: 'Legacy web load balancer', ingress: [world(80), world(443)] },
    { id: sg('internal-alb-sg'), name: 'internal-alb-sg', vpcId: vpcProd, description: 'Internal load balancer', ingress: [{ protocol: 'tcp', from: 443, to: 443, cidrs: ['10.0.0.0/8'] }] },
    {
      id: sg('app-sg'),
      name: 'app-sg',
      vpcId: vpcProd,
      description: 'Application instances',
      ingress: [
        { protocol: 'tcp', from: 8080, to: 8080, groups: [sg('web-alb-sg'), sg('internal-alb-sg')] },
        { protocol: 'tcp', from: 22, to: 22, groups: [sg('bastion-sg')] },
      ],
    },
    { id: sg('eks-cluster-sg'), name: 'eks-cluster-sg', vpcId: vpcProd, description: 'EKS control plane', ingress: [{ protocol: 'tcp', from: 443, to: 443, cidrs: ['10.10.0.0/16'] }] },
    {
      id: sg('eks-node-sg'),
      name: 'eks-node-sg',
      vpcId: vpcProd,
      description: 'EKS worker nodes',
      ingress: [
        { protocol: '-1', groups: [sg('eks-node-sg')] },
        { protocol: 'tcp', from: 1025, to: 65535, groups: [sg('eks-cluster-sg')] },
        { protocol: 'tcp', from: 443, to: 443, groups: [sg('web-alb-sg')] },
      ],
    },
    {
      id: sg('db-sg'),
      name: 'db-sg',
      vpcId: vpcProd,
      description: 'Databases',
      ingress: [
        { protocol: 'tcp', from: 5432, to: 5432, groups: [sg('app-sg'), sg('eks-node-sg')] },
        { protocol: 'tcp', from: 3306, to: 3306, groups: [sg('app-sg')] },
      ],
    },
    { id: sg('cache-sg'), name: 'cache-sg', vpcId: vpcProd, description: 'Redis', ingress: [{ protocol: 'tcp', from: 6379, to: 6379, groups: [sg('app-sg'), sg('eks-node-sg')] }] },
    { id: sg('shared-services-sg'), name: 'shared-services-sg', vpcId: vpcShared, description: 'Shared services', ingress: [{ protocol: 'tcp', from: 443, to: 443, cidrs: ['10.0.0.0/8'] }] },
  ];

  const subnet = (name: string) => `subnet-${hexId(`subnet:${name}`, 17)}`;
  const instance = (name: string, i: number, extra: Partial<FakeInstance> & Pick<FakeInstance, 'securityGroups' | 'vpcId'>): FakeInstance => ({
    id: `i-${hexId(`i:${name}`, 17)}`,
    type: 'm6i.large',
    image: `ami-${hexId('al2023', 17)}`,
    launched: ago(5 + ((i * 7) % 60)),
    privateIp: `10.10.${10 + Math.floor(i / 200)}.${(i % 200) + 20}`,
    subnetId: subnet(`private-${i % 3}`),
    imds: { tokens: 'required', hops: 2 },
    ...extra,
    tags: { Name: name, env: 'production', ...extra.tags },
  });
  const APP_FLEET: Array<[string, string, string]> = [
    ['storefront-web-1', 'storefront', 'storefront'],
    ['storefront-web-2', 'storefront', 'storefront'],
    ['storefront-web-3', 'storefront', 'storefront'],
    ['checkout-api-1', 'checkout', 'checkout'],
    ['checkout-api-2', 'checkout', 'checkout'],
    ['payments-api-1', 'payments', 'payments'],
    ['payments-api-2', 'payments', 'payments'],
    ['search-api-1', 'search', 'search'],
    ['search-api-2', 'search', 'search'],
    ['jobs-worker-1', 'infrastructure', 'platform'],
    ['jobs-worker-2', 'infrastructure', 'platform'],
    ['assistant-gateway-1', 'ai-assistants', 'ml'],
  ];
  const usInstances: FakeInstance[] = [
    instance('bastion', 0, {
      type: 't3.micro',
      securityGroups: [sg('bastion-sg')],
      publicIp: '54.210.14.7',
      vpcId: vpcProd,
      subnetId: subnet('public-0'),
      profile: 'bastion-role',
      launched: ago(310),
      tags: { team: 'platform' },
    }),
    ...APP_FLEET.map(([name, service, team], i) =>
      instance(name, i + 1, {
        securityGroups: [sg('app-sg')],
        vpcId: vpcProd,
        profile: 'app-instance-role',
        tags: { service, team },
        // Launched from an old launch template that still allows IMDSv1.
        ...(name === 'jobs-worker-2' ? { imds: { tokens: 'optional', hops: 1 } } : {}),
      }),
    ),
    ...Array.from({ length: 12 }, (_, i) =>
      instance(`prod-eks-node-${i + 1}`, 40 + i, {
        type: 'm6i.xlarge',
        securityGroups: [sg('eks-node-sg')],
        vpcId: vpcProd,
        profile: 'eks-node-role',
        tags: { team: 'platform', 'eks:cluster-name': 'prod-eks', 'kubernetes.io/cluster/prod-eks': 'owned' },
      }),
    ),
  ];

  const volumesFor = (region: string, instances: FakeInstance[]): FakeVolume[] =>
    instances.map((i) => ({
      id: `vol-${hexId(`vol:${i.id}`, 17)}`,
      size: i.type.startsWith('t3') ? 16 : 100,
      encrypted: true,
      kmsKeyId: kmsArn(region, 'ebs-default'),
      instanceId: i.id,
      tags: { Name: `${i.tags?.Name ?? i.id}-root` },
    }));
  const snapshot = (name: string, days: number, extra: Partial<FakeSnapshot> = {}): FakeSnapshot => ({
    id: `snap-${hexId(`snap:${name}`, 17)}`,
    volumeId: `vol-${hexId(`snapvol:${name}`, 17)}`,
    size: 100,
    encrypted: true,
    started: ago(days),
    description: name,
    tags: { Name: name },
    ...extra,
  });
  const usSnapshots: FakeSnapshot[] = [
    // Shared publicly during a 2021 database migration and never cleaned up.
    snapshot('mysql-migration-2021', 1250, { size: 500, encrypted: false, public: true, tags: { Name: 'mysql-migration-2021', team: 'data' } }),
    ...['orders-db', 'payments-db', 'search-meta-db', 'storefront-web', 'checkout-api', 'payments-api', 'search-api', 'jobs-worker', 'bastion', 'prod-eks-node', 'reporting'].map((n, i) => snapshot(`${n}-weekly`, 1 + i)),
  ];

  const database = (id: string, engine: string, version: string, extra: Partial<FakeDatabase> = {}): FakeDatabase => ({
    id,
    engine,
    version,
    instanceClass: 'db.r6g.large',
    public: false,
    encrypted: true,
    kmsKeyId: kmsArn(US, 'rds-default'),
    iamAuth: true,
    multiAz: true,
    backupDays: 14,
    deletionProtection: true,
    autoMinorUpgrade: true,
    securityGroups: [sg('db-sg')],
    ...extra,
    tags: { env: 'production', ...extra.tags },
  });
  const usDatabases: FakeDatabase[] = [
    database('orders-db', 'postgres', '15.6', { tags: { service: 'checkout', team: 'checkout' } }),
    database('payments-db', 'postgres', '15.6', { instanceClass: 'db.r6g.xlarge', tags: { service: 'payments', team: 'payments' } }),
    database('search-meta-db', 'postgres', '15.6', { instanceClass: 'db.t4g.medium', tags: { service: 'search', team: 'search' } }),
    // An analytics replica someone made reachable for a BI tool, created before encryption was the default.
    database('reporting-replica', 'postgres', '15.6', { public: true, encrypted: false, kmsKeyId: undefined, backupDays: 7, tags: { team: 'analytics' } }),
    database('legacy-mysql', 'mysql', '8.0.35', { instanceClass: 'db.m5.large', backupDays: 0, tags: { team: 'platform' } }),
  ];

  const ALB_ATTRS = { 'access_logs.s3.enabled': 'true', 'deletion_protection.enabled': 'true', 'routing.http.drop_invalid_header_fields.enabled': 'true' };
  const MODERN_TLS = 'ELBSecurityPolicy-TLS13-1-2-2021-06';
  const alb = (name: string, securityGroups: string[], tags: Record<string, string>, scheme: FakeLoadBalancer['scheme'] = 'internet-facing'): FakeLoadBalancer => ({
    name,
    type: 'application',
    scheme,
    securityGroups,
    listeners:
      scheme === 'internal'
        ? [{ port: 443, protocol: 'HTTPS', sslPolicy: MODERN_TLS }]
        : [
            { port: 80, protocol: 'HTTP', redirectHttps: true },
            { port: 443, protocol: 'HTTPS', sslPolicy: MODERN_TLS },
          ],
    attributes: ALB_ATTRS,
    tags: { env: 'production', ...tags },
  });
  const usLoadBalancers: FakeLoadBalancer[] = [
    alb('storefront-alb', [sg('web-alb-sg')], { service: 'storefront', team: 'storefront' }),
    alb('api-alb', [sg('web-alb-sg')], { team: 'platform' }),
    alb('internal-alb', [sg('internal-alb-sg')], { team: 'platform' }, 'internal'),
    {
      name: 'payments-nlb',
      type: 'network',
      scheme: 'internet-facing',
      listeners: [{ port: 443, protocol: 'TLS', sslPolicy: MODERN_TLS }],
      attributes: { 'access_logs.s3.enabled': 'true', 'deletion_protection.enabled': 'true' },
      tags: { service: 'payments', team: 'payments', env: 'production' },
    },
    // The pre-2020 web tier: plain HTTP, a 2016 TLS policy and no access logs.
    {
      name: 'legacy-web',
      type: 'application',
      scheme: 'internet-facing',
      securityGroups: [sg('legacy-web-sg')],
      listeners: [
        { port: 80, protocol: 'HTTP' },
        { port: 443, protocol: 'HTTPS', sslPolicy: 'ELBSecurityPolicy-2016-08' },
      ],
      attributes: ALB_ATTRS,
      tags: { team: 'platform' },
    },
  ];

  const key = (region: string, alias: string, days: number, extra: Partial<FakeKey> = {}): FakeKey => ({
    id: keyId(region, alias),
    alias,
    created: ago(days),
    rotation: true,
    tags: { team: 'security' },
    ...extra,
  });
  const awsKey = (region: string, alias: string): FakeKey => ({ id: keyId(region, `aws/${alias}`), alias: `aws/${alias}`, manager: 'AWS', created: ago(1400) });

  const fn = (name: string, role: string, runtime: string, days: number, extra: Partial<FakeFunction> = {}): FakeFunction => ({
    name,
    role,
    runtime,
    modified: ago(days),
    tracing: 'Active',
    env: { LOG_LEVEL: 'info', STRIPE_SECRET_ARN: `arn:aws:secretsmanager:us-east-1:${ACCT}:secret:lambda/stripe-Ab12Cd` },
    ...extra,
    tags: { env: 'production', ...extra.tags },
  });
  const LAMBDA_FLEET: Array<[string, string, string, string]> = [
    ['orders-api', 'orders-api-role', 'nodejs20.x', 'checkout'],
    ['orders-events', 'orders-api-role', 'nodejs20.x', 'checkout'],
    ['cart-sync', 'orders-api-role', 'nodejs20.x', 'checkout'],
    ['payments-webhook', 'payments-webhook-role', 'nodejs20.x', 'payments'],
    ['payments-reconcile', 'payments-webhook-role', 'python3.12', 'payments'],
    ['refunds-worker', 'payments-webhook-role', 'java21', 'payments'],
    ['search-indexer', 'search-indexer-role', 'python3.12', 'search'],
    ['search-suggest-warmup', 'search-indexer-role', 'nodejs20.x', 'search'],
    ['catalog-sync', 'search-indexer-role', 'python3.11', 'search'],
    ['email-sender', 'notifications-role', 'nodejs20.x', 'growth'],
    ['sms-sender', 'notifications-role', 'nodejs20.x', 'growth'],
    ['push-sender', 'notifications-role', 'nodejs18.x', 'growth'],
    ['image-resize', 'image-resize-role', 'nodejs20.x', 'storefront'],
    ['image-optimize', 'image-resize-role', 'provided.al2023', 'storefront'],
    ['audit-forwarder', 'audit-forwarder-role', 'python3.12', 'security'],
    ['guardduty-notify', 'audit-forwarder-role', 'python3.12', 'security'],
    ['config-remediate', 'audit-forwarder-role', 'python3.11', 'security'],
    ['nightly-reports', 'report-export-role', 'python3.12', 'analytics'],
    ['assistant-tools', 'notifications-role', 'python3.12', 'ml'],
    ['feature-flags-sync', 'orders-api-role', 'nodejs20.x', 'platform'],
  ];
  const usFunctions: FakeFunction[] = [
    // Public, unauthenticated function URL with a database password in plain text.
    fn('report-export', 'report-export-role', 'python3.12', 40, {
      url: { authType: 'NONE' },
      env: { LOG_LEVEL: 'info', DB_HOST: 'reporting-replica.internal', DB_PASSWORD: 'not-a-real-password' },
      tags: { team: 'analytics' },
    }),
    fn('legacy-thumbnailer', 'thumbnailer-role', 'python3.7', 900, { tags: { team: 'storefront' } }),
    ...LAMBDA_FLEET.map(([name, role, runtime, team], i) => fn(name, role, runtime, 3 + i * 4, { tags: { team } })),
  ];

  // ---------------------------------------------------------------- eu-west-1
  const vpcEu = `vpc-${hexId('vpc-eu-prod', 17)}`;
  const vpcEuDefault = `vpc-${hexId('vpc-eu-default', 17)}`;
  const euGroups: FakeSecurityGroup[] = [
    { id: sg('eu-default-prod'), name: 'default', vpcId: vpcEu, description: 'default VPC security group', ingress: [], egress: [] },
    // The untouched default VPC still has the default security group's allow-all-from-itself rule.
    {
      id: sg('eu-default-default'),
      name: 'default',
      vpcId: vpcEuDefault,
      description: 'default VPC security group',
      ingress: [{ protocol: '-1', groups: [sg('eu-default-default')] }],
    },
    { id: sg('eu-web-alb-sg'), name: 'eu-web-alb-sg', vpcId: vpcEu, description: 'EU web load balancer', ingress: [world(80), world(443)] },
    { id: sg('eu-app-sg'), name: 'eu-app-sg', vpcId: vpcEu, description: 'EU application instances', ingress: [{ protocol: 'tcp', from: 8080, to: 8080, groups: [sg('eu-web-alb-sg')] }] },
    { id: sg('eu-db-sg'), name: 'eu-db-sg', vpcId: vpcEu, description: 'EU databases', ingress: [{ protocol: 'tcp', from: 5432, to: 5432, groups: [sg('eu-app-sg')] }] },
  ];
  const EU_FLEET: Array<[string, string, string]> = [
    ['eu-storefront-web-1', 'storefront', 'storefront'],
    ['eu-storefront-web-2', 'storefront', 'storefront'],
    ['eu-checkout-api-1', 'checkout', 'checkout'],
    ['eu-checkout-api-2', 'checkout', 'checkout'],
  ];
  const euInstances: FakeInstance[] = EU_FLEET.map(([name, service, team], i) =>
    instance(name, 100 + i, { securityGroups: [sg('eu-app-sg')], vpcId: vpcEu, profile: 'eu-app-instance-role', privateIp: `10.30.1.${20 + i}`, tags: { service, team } }),
  );

  return {
    accountId: ACCT,
    root: { created: ago(2400), mfa: false, accessKeys: 0, passwordLastUsed: ago(120) },
    passwordPolicy: {
      MinimumPasswordLength: 14,
      RequireSymbols: true,
      RequireNumbers: true,
      RequireUppercaseCharacters: true,
      RequireLowercaseCharacters: true,
      MaxPasswordAge: 90,
      PasswordReusePrevention: 24,
      AllowUsersToChangePassword: true,
    },
    accountPublicAccessBlock: null,
    users,
    groups,
    roles,
    policies,
    buckets,
    regions: {
      [US]: {
        ebsEncryptionByDefault: true,
        guardduty: true,
        configRecorder: true,
        accessAnalyzer: true,
        vpcs: [
          { id: vpcProd, cidr: '10.10.0.0/16', flowLogs: true, tags: { Name: 'prod', env: 'production' } },
          { id: vpcShared, cidr: '10.20.0.0/16', flowLogs: true, tags: { Name: 'shared-services' } },
        ],
        securityGroups: usGroups,
        instances: usInstances,
        volumes: volumesFor(US, usInstances),
        snapshots: usSnapshots,
        databases: usDatabases,
        loadBalancers: usLoadBalancers,
        trails: [
          {
            name: 'org-trail',
            bucket: 'acme-cloudtrail-logs',
            multiRegion: true,
            validation: true,
            kmsKeyId: kmsArn(US, 'cloudtrail'),
            cloudWatchLogGroup: `arn:aws:logs:us-east-1:${ACCT}:log-group:cloudtrail/org-trail:*`,
            logging: true,
            managementEvents: true,
            s3DataEvents: true,
            tags: { team: 'security' },
          },
        ],
        keys: [
          key(US, 's3-default', 900),
          key(US, 'ebs-default', 900),
          key(US, 'rds-default', 900),
          key(US, 'cloudtrail', 1200),
          key(US, 'secrets', 800),
          key(US, 'lambda-env', 600),
          key(US, 'eks-secrets', 600),
          // Tokenization key created by hand for the PCI scope; rotation was never switched on.
          key(US, 'payments-tokenization', 700, { rotation: false, tags: { team: 'payments', 'data-classification': 'pci' } }),
          awsKey(US, 's3'),
          awsKey(US, 'ebs'),
          awsKey(US, 'rds'),
        ],
        functions: usFunctions,
        eks: [{ name: 'prod-eks', version: '1.30', publicAccess: true, privateAccess: true, secretsEncryption: true, logging: ['api', 'audit', 'authenticator'], tags: { team: 'platform', env: 'production' } }],
      },
      [EU]: {
        ebsEncryptionByDefault: true,
        guardduty: false,
        configRecorder: false,
        accessAnalyzer: true,
        vpcs: [
          { id: vpcEu, cidr: '10.30.0.0/16', flowLogs: true, tags: { Name: 'eu-prod', env: 'production' } },
          { id: vpcEuDefault, cidr: '172.31.0.0/16', isDefault: true, flowLogs: false },
        ],
        securityGroups: euGroups,
        instances: euInstances,
        volumes: volumesFor(EU, euInstances),
        snapshots: ['eu-orders-db', 'eu-storefront-web', 'eu-checkout-api'].map((n, i) => snapshot(`${n}-weekly`, 2 + i)),
        databases: [database('eu-orders-db', 'postgres', '15.6', { kmsKeyId: kmsArn(EU, 'rds-default'), securityGroups: [sg('eu-db-sg')], tags: { service: 'checkout', team: 'checkout' } })],
        loadBalancers: [alb('eu-storefront-alb', [sg('eu-web-alb-sg')], { service: 'storefront', team: 'storefront' })],
        trails: [
          // A single-region trail from before the organization trail existed; logging was stopped.
          {
            name: 'legacy-trail',
            bucket: 'acme-audit-archive',
            multiRegion: false,
            validation: true,
            kmsKeyId: kmsArn(EU, 'eu-s3-default'),
            cloudWatchLogGroup: `arn:aws:logs:eu-west-1:${ACCT}:log-group:cloudtrail/legacy:*`,
            logging: false,
            managementEvents: true,
            s3DataEvents: false,
            tags: { team: 'security' },
          },
        ],
        keys: [key(EU, 'eu-s3-default', 500), key(EU, 'ebs-default', 500), key(EU, 'rds-default', 500), awsKey(EU, 's3')],
        functions: [
          fn('eu-orders-api', 'orders-api-role', 'nodejs20.x', 6, { tags: { team: 'checkout' } }),
          fn('eu-image-resize', 'image-resize-role', 'nodejs20.x', 11, { tags: { team: 'storefront' } }),
          fn('eu-gdpr-export', 'report-export-role', 'python3.12', 20, { tags: { team: 'data' } }),
        ],
      },
    },
  };
}
