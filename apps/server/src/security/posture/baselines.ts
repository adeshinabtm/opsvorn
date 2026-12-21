// Compliant reference configurations for every resource type. They document the normalized
// config shape collectors produce, seed the fixture environment, back the custom rule editor's
// field reference, and anchor the rule tests: every built-in rule passes on its type's baseline and
// fails on the baseline with the rule's failPatch applied.

const DAY = 86_400_000;
const ago = (now: number, days: number) => new Date(now - days * DAY).toISOString();

export const ACCOUNT_ID = '111122223333';

export function baseline(type: string, now: number): Record<string, unknown> {
  switch (type) {
    // ---------------------------------------------------------------- aws
    case 'aws.account':
      return {
        accountId: ACCOUNT_ID,
        root: { mfaEnabled: true, hardwareMfa: true, accessKeys: 0, lastUsedAt: ago(now, 120), passwordEnabled: true },
        passwordPolicy: {
          minimumLength: 14,
          requireSymbols: true,
          requireNumbers: true,
          requireUppercase: true,
          requireLowercase: true,
          maxAgeDays: 90,
          reusePrevention: 24,
          allowUsersToChange: true,
        },
        publicAccessBlock: { blockPublicAcls: true, ignorePublicAcls: true, blockPublicPolicy: true, restrictPublicBuckets: true },
        cloudtrail: { trails: 1, multiRegionLogging: true, managementEvents: true },
        supportRole: true,
        regions: ['us-east-1', 'us-west-2'],
        counts: { users: 4, roles: 12, policies: 6, mfaDevices: 4 },
      };
    case 'aws.region':
      return {
        accountId: ACCOUNT_ID,
        ebsEncryptionByDefault: true,
        guardduty: { enabled: true, status: 'ENABLED', findingFrequency: 'FIFTEEN_MINUTES' },
        configRecorder: { exists: true, recording: true, allSupported: true, includeGlobalResources: true },
        accessAnalyzer: true,
      };
    case 'aws.iam.user':
      return {
        arn: `arn:aws:iam::${ACCOUNT_ID}:user/alice`,
        createdAt: ago(now, 400),
        consoleAccess: true,
        passwordLastUsed: ago(now, 2),
        passwordLastChanged: ago(now, 40),
        mfaEnabled: true,
        accessKeys: [{ id: 'AKIAEXAMPLEKEY000001', active: true, createdAt: ago(now, 30), lastUsedAt: ago(now, 1) }],
        groups: ['developers'],
        attachedPolicies: [],
        inlinePolicies: [],
        admin: false,
        escalations: [],
        lastActivityAt: ago(now, 1),
      };
    case 'aws.iam.role':
      return {
        arn: `arn:aws:iam::${ACCOUNT_ID}:role/app-runtime`,
        createdAt: ago(now, 300),
        path: '/',
        serviceLinked: false,
        trust: { public: false, services: ['ec2.amazonaws.com'], federated: [], crossAccount: [] },
        attachedPolicies: [{ name: 'AmazonS3ReadOnlyAccess', arn: 'arn:aws:iam::aws:policy/AmazonS3ReadOnlyAccess' }],
        inlinePolicies: [],
        admin: false,
        escalations: [],
        lastUsedAt: ago(now, 1),
      };
    case 'aws.iam.group':
      return {
        arn: `arn:aws:iam::${ACCOUNT_ID}:group/developers`,
        members: 3,
        attachedPolicies: [{ name: 'ReadOnlyAccess', arn: 'arn:aws:iam::aws:policy/ReadOnlyAccess' }],
        inlinePolicies: [],
        admin: false,
        escalations: [],
      };
    case 'aws.iam.policy':
      return {
        arn: `arn:aws:iam::${ACCOUNT_ID}:policy/app-s3-read`,
        defaultVersion: 'v1',
        attachments: 1,
        fullAdmin: false,
        wildcardActions: [],
        document: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: ['s3:GetObject'], Resource: 'arn:aws:s3:::app-assets/*' }] },
      };
    case 'aws.s3.bucket':
      return {
        arn: 'arn:aws:s3:::acme-app-assets',
        createdAt: ago(now, 500),
        publicAccessBlock: { blockPublicAcls: true, ignorePublicAcls: true, blockPublicPolicy: true, restrictPublicBuckets: true },
        effectivePublicAccessBlock: { blockPublicAcls: true, ignorePublicAcls: true, blockPublicPolicy: true, restrictPublicBuckets: true },
        public: false,
        policyPublic: false,
        aclPublic: false,
        publicActions: [],
        externalAccounts: [],
        secureTransport: true,
        encryption: { enabled: true, algorithm: 'aws:kms', kmsKeyId: `arn:aws:kms:us-east-1:${ACCOUNT_ID}:key/1111`, bucketKey: true },
        versioning: { status: 'Enabled', mfaDelete: true },
        logging: { enabled: true, targetBucket: 'acme-access-logs' },
        ownership: 'BucketOwnerEnforced',
      };
    case 'aws.ec2.instance':
      return {
        instanceId: 'i-0abc123',
        state: 'running',
        instanceType: 't3.medium',
        imageId: 'ami-0abc',
        launchedAt: ago(now, 20),
        publicIp: null,
        privateIp: '10.0.1.10',
        vpcId: 'vpc-0abc',
        subnetId: 'subnet-0abc',
        securityGroups: ['sg-0app'],
        iamRole: 'app-runtime',
        metadataOptions: { httpTokens: 'required', httpEndpoint: 'enabled', hopLimit: 1 },
        exposure: { internet: false, openPorts: [] },
        roleAdmin: false,
        stoppedSince: null,
      };
    case 'aws.ec2.security-group':
      return {
        groupId: 'sg-0app',
        groupName: 'app',
        vpcId: 'vpc-0abc',
        isDefault: false,
        ingress: [
          { protocol: 'tcp', fromPort: 443, toPort: 443, source: '0.0.0.0/0', world: true },
          { protocol: 'tcp', fromPort: 22, toPort: 22, source: '10.0.0.0/8', world: false },
        ],
        egress: [{ protocol: 'all', fromPort: 0, toPort: 65535, source: '0.0.0.0/0', world: true }],
        attachments: 2,
      };
    case 'aws.ec2.volume':
      return { volumeId: 'vol-0abc', encrypted: true, kmsKeyId: 'alias/aws/ebs', sizeGb: 100, state: 'in-use', attachedTo: 'i-0abc123' };
    case 'aws.ec2.snapshot':
      return { snapshotId: 'snap-0abc', volumeId: 'vol-0abc', encrypted: true, public: false, sharedWith: [], startedAt: ago(now, 3) };
    case 'aws.ec2.vpc':
      return { vpcId: 'vpc-0abc', cidr: '10.0.0.0/16', isDefault: false, flowLogs: { enabled: true, destinations: ['cloud-watch-logs'] } };
    case 'aws.rds.instance':
      return {
        dbInstanceId: 'orders-db',
        engine: 'postgres',
        engineVersion: '16.3',
        instanceClass: 'db.r6g.large',
        publiclyAccessible: false,
        storageEncrypted: true,
        kmsKeyId: `arn:aws:kms:us-east-1:${ACCOUNT_ID}:key/2222`,
        multiAz: true,
        backupRetentionDays: 14,
        deletionProtection: true,
        autoMinorVersionUpgrade: true,
        iamAuth: true,
        vpcSecurityGroups: ['sg-0db'],
      };
    case 'aws.cloudtrail.trail':
      return {
        arn: `arn:aws:cloudtrail:us-east-1:${ACCOUNT_ID}:trail/org-trail`,
        homeRegion: 'us-east-1',
        multiRegion: true,
        logging: true,
        logFileValidation: true,
        kmsKeyId: `arn:aws:kms:us-east-1:${ACCOUNT_ID}:key/3333`,
        s3Bucket: 'acme-cloudtrail',
        cloudWatchLogsGroup: 'arn:aws:logs:us-east-1:111122223333:log-group:cloudtrail',
        managementEvents: true,
        s3DataEvents: true,
        bucketPublic: false,
        bucketLogging: true,
      };
    case 'aws.kms.key':
      return {
        keyId: '1111',
        arn: `arn:aws:kms:us-east-1:${ACCOUNT_ID}:key/1111`,
        manager: 'CUSTOMER',
        state: 'Enabled',
        spec: 'SYMMETRIC_DEFAULT',
        rotation: true,
        policyPublic: false,
        createdAt: ago(now, 200),
      };
    case 'aws.lambda.function':
      return {
        arn: `arn:aws:lambda:us-east-1:${ACCOUNT_ID}:function:resize-images`,
        runtime: 'nodejs20.x',
        deprecatedRuntime: false,
        role: 'resize-images-role',
        lastModified: ago(now, 10),
        functionUrl: null,
        policyPublic: false,
        envVars: ['BUCKET', 'LOG_LEVEL'],
        envSecrets: [],
        tracing: 'Active',
        roleAdmin: false,
      };
    case 'aws.eks.cluster':
      return {
        arn: `arn:aws:eks:us-east-1:${ACCOUNT_ID}:cluster/prod`,
        version: '1.31',
        supportedVersion: true,
        endpointPublicAccess: true,
        publicAccessCidrs: ['203.0.113.0/24'],
        endpointPrivateAccess: true,
        secretsEncryption: true,
        logging: ['api', 'audit', 'authenticator', 'controllerManager', 'scheduler'],
      };
    case 'aws.elb.load-balancer':
      return {
        arn: `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT_ID}:loadbalancer/app/web/abc`,
        type: 'application',
        scheme: 'internet-facing',
        listeners: [
          { port: 443, protocol: 'HTTPS', sslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06', redirectsToHttps: false, modernTls: true },
          { port: 80, protocol: 'HTTP', sslPolicy: null, redirectsToHttps: true, modernTls: true },
        ],
        accessLogs: true,
        deletionProtection: true,
        dropInvalidHeaders: true,
      };

    // ---------------------------------------------------------------- gcp
    case 'gcp.project':
      return {
        projectId: 'acme-analytics',
        auditLogging: { allServices: true, dataRead: true, dataWrite: true, exemptedMembers: [] },
        logSinks: { total: 2, allLogs: 1 },
        defaultNetwork: false,
        osLogin: true,
      };
    case 'gcp.iam.member':
      return {
        member: 'user:alice@acme.example',
        kind: 'user',
        domain: 'acme.example',
        roles: ['roles/viewer', 'roles/bigquery.dataViewer'],
        primitiveRoles: [],
        adminRoles: [],
        saUserAtProject: false,
        kmsAdminAndCrypto: false,
        saAdminAndUser: false,
        personalAccount: false,
      };
    case 'gcp.iam.service-account':
      return {
        email: 'etl@acme-analytics.iam.gserviceaccount.com',
        disabled: false,
        defaultCompute: false,
        userManagedKeys: [],
        roles: ['roles/bigquery.dataEditor'],
        adminRoles: [],
      };
    case 'gcp.storage.bucket':
      return {
        location: 'US',
        storageClass: 'STANDARD',
        uniformBucketLevelAccess: true,
        publicAccessPrevention: 'enforced',
        public: false,
        publicMembers: [],
        versioning: true,
        logging: true,
        retentionPolicy: false,
        cmek: false,
      };
    case 'gcp.compute.firewall':
      return {
        network: 'prod-vpc',
        direction: 'INGRESS',
        disabled: false,
        priority: 1000,
        logging: true,
        sourceRanges: ['0.0.0.0/0'],
        ingress: [{ protocol: 'tcp', fromPort: 443, toPort: 443, source: '0.0.0.0/0', world: true }],
      };
    case 'gcp.compute.instance':
      return {
        zone: 'us-central1-a',
        status: 'RUNNING',
        machineType: 'e2-standard-4',
        publicIp: false,
        serviceAccount: 'etl@acme-analytics.iam.gserviceaccount.com',
        defaultServiceAccount: false,
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        fullApiScope: true,
        shieldedVm: { secureBoot: true, vtpm: true, integrityMonitoring: true },
        ipForwarding: false,
        serialPort: false,
        blockProjectSshKeys: true,
        osLogin: true,
      };
    case 'gcp.sql.instance':
      return {
        databaseVersion: 'POSTGRES_15',
        publicIp: false,
        authorizedNetworks: [],
        worldAuthorized: false,
        requireSsl: true,
        sslMode: 'TRUSTED_CLIENT_CERTIFICATE_REQUIRED',
        backups: true,
        pointInTimeRecovery: true,
      };

    // ---------------------------------------------------------------- azure
    case 'azure.subscription':
      return {
        subscriptionId: '00000000-0000-0000-0000-000000000001',
        defender: { VirtualMachines: 'Standard', SqlServers: 'Standard', StorageAccounts: 'Standard', Containers: 'Standard', KeyVaults: 'Standard', Arm: 'Standard' },
        activityLogDiagnostics: true,
        activityLogCategories: ['Administrative', 'Security', 'Policy', 'Alert'],
        owners: 2,
      };
    case 'azure.rbac.principal':
      return {
        principalId: '11111111-0000-0000-0000-000000000001',
        principalType: 'User',
        roles: [{ name: 'Reader', scope: '/subscriptions/00000000-0000-0000-0000-000000000001', scopeLevel: 'subscription' }],
        owner: false,
        userAccessAdmin: false,
        contributor: false,
      };
    case 'azure.rbac.role':
      return { roleType: 'CustomRole', actions: ['Microsoft.Storage/storageAccounts/read'], notActions: [], assignableScopes: ['/subscriptions/00000000-0000-0000-0000-000000000001'], subscriptionAdmin: false };
    case 'azure.storage.account':
      return {
        kind: 'StorageV2',
        httpsOnly: true,
        minTlsVersion: 'TLS1_2',
        allowBlobPublicAccess: false,
        publicNetworkAccess: 'Disabled',
        networkDefaultAction: 'Deny',
        infrastructureEncryption: true,
        cmek: true,
        allowSharedKeyAccess: false,
      };
    case 'azure.network.nsg':
      return {
        ingress: [{ name: 'allow-https', priority: 100, protocol: 'tcp', fromPort: 443, toPort: 443, source: 'Internet', world: true }],
        subnets: 1,
        interfaces: 2,
      };
    case 'azure.sql.server':
      return {
        version: '12.0',
        publicNetworkAccess: 'Disabled',
        minimalTlsVersion: '1.2',
        firewall: [{ name: 'office', start: '203.0.113.10', end: '203.0.113.20', world: false, azureServices: false }],
        worldFirewall: false,
        auditing: true,
        auditRetentionDays: 120,
        adAdmin: true,
        tdeAllDatabases: true,
        databases: 2,
      };
    case 'azure.keyvault.vault':
      return { softDelete: true, purgeProtection: true, rbacAuthorization: true, publicNetworkAccess: 'Disabled', networkDefaultAction: 'Deny' };
    case 'azure.compute.vm':
      return { osType: 'Linux', vmSize: 'Standard_D4s_v5', publicIp: false, passwordAuthentication: false, managedDisks: true, encryptionAtHost: true, identity: true };
    case 'azure.compute.disk':
      return { sizeGb: 128, encryptionType: 'EncryptionAtRestWithCustomerKey', attached: true, networkAccessPolicy: 'DenyAll', publicNetworkAccess: 'Disabled' };

    // ---------------------------------------------------------------- kubernetes
    case 'k8s.workload':
      return {
        cluster: 'prod-us',
        namespace: 'shop',
        kind: 'Deployment',
        replicas: 3,
        serviceAccountName: 'checkout',
        automountServiceAccountToken: false,
        hostNetwork: false,
        hostPID: false,
        hostIPC: false,
        hostPathVolumes: [],
        containers: [
          {
            name: 'app',
            image: 'registry.acme.example/checkout:1.42.0',
            imageTag: '1.42.0',
            latestTag: false,
            privileged: false,
            allowPrivilegeEscalation: false,
            runAsNonRoot: true,
            runAsUser: 10001,
            readOnlyRootFilesystem: true,
            capabilitiesAdd: [],
            capabilitiesDrop: ['ALL'],
            seccompProfile: 'RuntimeDefault',
            limits: { cpu: '500m', memory: '512Mi' },
            requests: { cpu: '100m', memory: '256Mi' },
            hostPorts: [],
            livenessProbe: true,
            readinessProbe: true,
            secretEnv: [],
            plaintextSecrets: [],
          },
        ],
      };
    case 'k8s.namespace':
      return { cluster: 'prod-us', networkPolicies: 2, psaEnforce: 'restricted', system: false, workloads: 4 };
    case 'k8s.rbac.role':
      return {
        cluster: 'prod-us',
        kind: 'Role',
        namespace: 'shop',
        builtIn: false,
        rules: [{ apiGroups: [''], resources: ['configmaps'], verbs: ['get', 'list'] }],
        wildcard: false,
        secretsRead: false,
        escalationVerbs: [],
        podCreate: false,
        podExec: false,
      };
    case 'k8s.rbac.binding':
      return {
        cluster: 'prod-us',
        kind: 'RoleBinding',
        namespace: 'shop',
        builtIn: false,
        roleRef: { kind: 'Role', name: 'config-reader' },
        subjects: [{ kind: 'ServiceAccount', name: 'checkout', namespace: 'shop' }],
        clusterAdmin: false,
        anonymous: false,
        systemMasters: false,
      };
    case 'k8s.service-account':
      return { cluster: 'prod-us', namespace: 'shop', default: false, automount: false, clusterAdmin: false, usedBy: 1 };
    case 'k8s.service':
      return { cluster: 'prod-us', namespace: 'shop', serviceType: 'LoadBalancer', ports: [443], loadBalancerSourceRanges: ['203.0.113.0/24'], externalIPs: [] };
    case 'k8s.ingress':
      return { cluster: 'prod-us', namespace: 'shop', tls: true, hosts: ['shop.acme.example'], ingressClass: 'nginx' };
    default:
      return {};
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Deep merge: objects merge recursively, arrays and scalars replace. */
export function applyPatch<T extends Record<string, unknown>>(base: T, patch: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? applyPatch(out[k] as Record<string, unknown>, v) : v;
  }
  return out as T;
}
