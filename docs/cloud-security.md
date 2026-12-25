# Cloud security

Cloud security posture management (CSPM) checks the configuration of your AWS accounts, Google
Cloud projects, Azure subscriptions and Kubernetes clusters for mistakes an attacker could use.
Collectors **read** each account's resources through read-only APIs and keep an **inventory** with
configuration history. **Rules** (200 built-in ones plus your own) judge every resource. A failing
rule becomes a **finding** with evidence, a risk score and remediation steps, and findings follow
an open → muted → resolved **lifecycle**. New critical findings **page** the owning service through
the same escalation policies alerts use. The same rules feed **compliance** scores for nine
frameworks, **identity risks**, **attack paths** that chain findings together, and **IaC scans**
that stop a misconfiguration in CI before it is deployed.

| Piece | Where |
| --- | --- |
| Shared types, resource types, frameworks, condition operators, severities (`@shared/posture`) | `apps/server/src/shared/posture.ts` |
| Scan pipeline: collect, inventory and history, evaluation, findings lifecycle, scores, scheduling | `apps/server/src/security/posture/scan.ts` |
| Pluggable cloud API transport and Kubernetes source | `security/posture/cloudapi.ts` |
| Collectors (AWS, Google Cloud, Azure, Kubernetes) | `security/posture/collectors/` |
| Built-in rule catalog | `security/posture/rules/` |
| Compliant reference configuration of every resource type | `security/posture/baselines.ts` |
| Framework controls and cross-framework mapping | `security/posture/frameworks.ts` |
| Condition language | `security/posture/conditions.ts` |
| Custom rules, previews, rule overrides | `security/posture/customrules.ts` |
| Risk context (exposure, sensitive data, admin rights, production, owner, service) | `security/posture/enrich.ts` |
| AWS IAM policy evaluation (admin and escalation detection) | `security/posture/iam.ts` |
| Findings explorer, CSV, mute and unmute | `security/posture/findings.ts` |
| Accounts, inventory, overview | `security/posture/inventory.ts` |
| Compliance and posture scores, HTML report | `security/posture/compliance.ts` |
| Identity risks | `security/posture/identity.ts` |
| Attack paths | `security/posture/attackpaths.ts` |
| Paging, notifications, change events, daily digest | `security/posture/alerting.ts` |
| IaC scanning (Terraform plans, CloudFormation, Kubernetes manifests) | `security/posture/iac.ts` |
| Settings | `security/posture/settings.ts` |
| Background loops (scheduler, mute expiry, digest, retention) | `security/posture/runtime.ts` |
| In-memory fake clouds and fixture accounts (tests, demo) | `security/posture/fake.ts`, `security/posture/fixtures/` |
| HTTP API (`/api/v1/posture/*`) | `apps/server/src/api/posture.ts` |
| Tables | `apps/server/src/db/schema.ts`, `cspm` section (see [Data model](#data-model)) |
| Web UI (`/cloud-security/*`) | `apps/web/src/pages/cloud-security/` |
| Tests | `apps/server/test/cspm-*.test.ts` |
| Demo data and dev server | `apps/server/scripts/demo-cspm.ts`, `apps/server/scripts/dev-cspm.ts` |

## Concepts

- **Account**: one scan target. Every AWS, Google Cloud or Azure account connected under
  **Data sources → Cloud** and every Kubernetes cluster reporting to Opsvorn gets a posture account
  automatically. New accounts start **disabled**: you opt in to scanning per account under
  **Cloud security → Settings**.
- **Resource**: a normalized cloud object (an S3 bucket, an IAM role, a firewall rule, a
  deployment). Opsvorn knows 41 resource types. `baselines.ts` documents the config shape of each
  type with a compliant example. The custom rule editor shows a real one from your inventory.
- **Rule**: a check that one resource type must pass. A rule has a severity, a category,
  framework controls, a rationale and remediation (console, CLI and Terraform).
- **Finding**: the latest result of one rule on one resource. Passing results are kept too,
  because compliance scores need them.
- **Score**: the share of evaluated resources with no open finding. Muted findings and `info`
  findings don't count against it. Opsvorn computes one posture score per account and overall, and
  one per compliance framework.

## Connecting accounts

Collection is **read-only**: no collector writes to a cloud. Give Opsvorn a read-only identity.

| Provider | Grant | What the collector reads |
| --- | --- | --- |
| AWS | The AWS managed policy **SecurityAudit** | STS caller identity. IAM authorization details, credential report, password policy, account summary, virtual MFA devices and access key last use. EC2 instances, security groups, volumes, snapshots and their permissions, VPCs, flow logs, network interfaces and EBS default encryption. ELBv2 load balancers, listeners, attributes and tags. S3 buckets with location, policy, ACL, encryption, versioning, logging, ownership controls, tags and public access block, plus the account's public access block. RDS instances. KMS keys, rotation, key policies, aliases and tags. CloudTrail trails, status, event selectors and tags. AWS Config recorders and their status. GuardDuty detectors. IAM Access Analyzer analyzers. Lambda functions, policies, function URLs and tags. EKS clusters. |
| Google Cloud | **Viewer** (`roles/viewer`) plus **Security Reviewer** (`roles/iam.securityReviewer`) on the project | Cloud Resource Manager (the project and its IAM policy). Compute project metadata, instances, firewalls and networks. IAM service accounts and their user-managed keys. Logging sinks. Cloud SQL instances. Cloud Storage buckets and their IAM policies. |
| Azure | **Reader** at subscription scope | Role assignments, role definitions and principals. Virtual machines and disks. Diagnostic settings. Key vaults. Network interfaces and security groups. Defender for Cloud pricing tiers. SQL servers. Storage accounts. |
| Kubernetes | Nothing more with the [opsvorn-k8s chart](ingest/kubernetes.md#kubernetes-posture) (`objects.posture`, on by default). With your own collector, the `k8sobjects` pulls and read-only ClusterRole below | Workloads, pods, namespaces, RBAC, service accounts, services, ingresses and network policies, as the cluster collector reports them. |

Which part of a cloud account is scanned comes from its configuration under **Data sources → Cloud**:

- **AWS**: the account's `regions` (default `us-east-1`). Global services (IAM, S3) are read
  once.
- **Google Cloud**: the `projectId`, else the account's external id, else the project of the
  service account key.
- **Azure**: the `subscriptionId`, else the account's external id.

Opsvorn never calls a Kubernetes API server. The cluster collector that reports the cluster pulls
the objects and sends them to Opsvorn's Kubernetes intake; Opsvorn keeps the spec of each top-level
object (env values, secret-looking arguments and status removed) and scans those (see
[Kubernetes posture](ingest/kubernetes.md#kubernetes-posture)). A cluster gets its posture
account once the collector has reported such objects. A collector you run yourself needs the
`k8sobjects` pulls from [that guide](ingest/kubernetes.md#an-opentelemetry-collector-you-already-run)
and this read-only ClusterRole:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: opsvorn-posture-reader
rules:
  - apiGroups: ['']
    resources: [pods, namespaces, serviceaccounts, services, replicationcontrollers]
    verbs: [get, list, watch]
  - apiGroups: [apps]
    resources: [deployments, statefulsets, daemonsets, replicasets]
    verbs: [get, list, watch]
  - apiGroups: [batch]
    resources: [jobs, cronjobs]
    verbs: [get, list, watch]
  - apiGroups: [rbac.authorization.k8s.io]
    resources: [roles, rolebindings, clusterroles, clusterrolebindings]
    verbs: [get, list, watch]
  - apiGroups: [networking.k8s.io]
    resources: [ingresses, networkpolicies]
    verbs: [get, list, watch]
```

### The transport

Collectors talk to clouds through a small transport, in `security/posture/cloudapi.ts`. The base
build ships no cloud SDKs: at startup Opsvorn binds its own transports. `security/posture/transports.ts`
signs AWS calls with SigV4 using the AWS integration's credentials and calls Google Cloud and Azure
with their integrations' read-only tokens. `telemetry/kubernetes/manifests.ts` serves the object
specs the Kubernetes intake stored. A build that binds its own before startup keeps them:

```ts
import { setPostureCloudApiFactory, setPostureKubernetesSource } from './security/posture/cloudapi';

// Called for every scan of a connected cloud account. Return null when the account has no usable
// credentials; the scan then fails with a clear error and keeps the existing inventory.
setPostureCloudApiFactory((ctx, account) => ({
  // Signs each request with SigV4 (`service` is the signing name) and sends it to the regional endpoint.
  aws: { call: (service, region, req, signal) => awsClient(account).send(service, region, req, signal) },
  // Authenticated GET/POST against absolute Google API or Azure Resource Manager URLs.
  gcp: { fetch: (url, init, signal) => googleClient(account).fetch(url, init, signal) },
  azure: { fetch: (url, init, signal) => armClient(account).fetch(url, init, signal) },
}));

setPostureKubernetesSource({
  clusters: async (ctx) => [{ name: 'prod-eks', externalId: null }], // clusters reporting to Opsvorn
  objects: async (ctx, cluster, signal) => listClusterObjects(cluster, signal), // raw API objects (kubectl get -o json)
});
```

Every response is `{status, headers, text}`. `CloudApiError(message, status, code)` reports a
failed call. A failure affects only its API area, for example `iam`, `ec2:eu-west-1:instances` or
`s3:<bucket>`: the scan records the error and carries on (see [Scans](#scans)). Tests, the demo
and fixture accounts bind `fake.ts`, which speaks the real wire formats over in-memory models.
Nothing in the tests touches the network.

## Scans

A scan of one account runs these steps:

1. **Collect** the account's resources through the transport.
2. **Store the inventory.** Opsvorn writes a configuration snapshot each time a resource is
   created, changed or deleted, with the diff.
3. **Evaluate** every enabled rule on every resource of its type.
4. **Move findings through their lifecycle**: open new failures, and resolve the ones that now
   pass or whose resource is gone.
5. **Page and notify** for new findings (see [Alerting and paging](#alerting-and-paging)).
6. **Update** the account's scores and the daily trend.

Scans are safe to fail:

- A scan that cannot collect anything records the error and leaves the inventory alone.
- A **partial** collection, for example one missing permission, treats unseen resources as
  deleted only for the resource types it fully enumerated.
- Rules that read data that could not be collected are **skipped**, so they keep their previous
  result instead of flapping to "fixed".

Scans run on a schedule. Every 60 seconds the leader instance checks which enabled accounts are due
(`scanIntervalMinutes`, default 6 hours) and scans them one at a time. **Scan now** on an account
(`POST /posture/accounts/:id/scan`) starts one at once. It returns the finished scan when it
completes within a few seconds and `202 {running: true}` otherwise. Enabling, disabling or editing
a rule re-evaluates the stored inventory without calling any cloud API.

## Rules

The built-in catalog has **200 rules**:

- **By provider**: 88 AWS, 34 Google Cloud, 40 Azure and 38 Kubernetes.
- **By severity**: 20 critical, 41 high, 83 medium, 55 low and 1 info.

Every rule belongs to one category:

| Category | Examples |
| --- | --- |
| Identity & access | Root MFA, unused credentials, admin policies, privilege escalation, basic Owner/Editor roles, cluster-admin bindings |
| Network exposure | SSH, RDP or database ports open to the internet, public IPs, open EKS endpoints, namespaces without network policies |
| Data protection | Public buckets and snapshots, public databases, versioning, backups, secrets in environment variables |
| Encryption | Unencrypted volumes, databases and storage, key rotation, HTTPS-only load balancers, TLS versions |
| Logging & monitoring | CloudTrail, AWS Config, flow logs, audit logs, diagnostic settings, audit retention |
| Compute | IMDSv2, supported runtimes and Kubernetes versions, Shielded VM, long-stopped instances |
| Workload hardening | Privileged containers, host namespaces, running as root, memory limits, `latest` images |
| Threat detection | GuardDuty, Microsoft Defender for Cloud |

Each rule maps to **CIS** controls for its provider. A theme such as `mfa`, `publicNetwork` or
`encryptionAtRest` maps it to the matching **PCI DSS**, **SOC 2**, **HIPAA**, **ISO 27001** and
**NIST 800-53** controls:

| Framework | Id | Version |
| --- | --- | --- |
| CIS AWS Foundations Benchmark | `cis-aws` | v3.0 |
| CIS Google Cloud Platform Foundation Benchmark | `cis-gcp` | v2.0 |
| CIS Microsoft Azure Foundations Benchmark | `cis-azure` | v2.0 |
| CIS Kubernetes Benchmark | `cis-k8s` | v1.8 |
| PCI DSS | `pci-dss` | 4.0 |
| SOC 2 | `soc2` | 2017 TSC |
| HIPAA Security Rule | `hipaa` | 45 CFR 164 |
| ISO/IEC 27001 | `iso27001` | 2022 |
| NIST SP 800-53 | `nist-800-53` | Rev. 5 |

Control titles are short paraphrases of each control's intent, not the standards' text.

Responders can **disable** any rule or **change its severity**:

```http
PATCH /api/v1/posture/rules/aws-root-hardware-mfa
{"enabled": false}
```

`{"severity": null}` restores a built-in rule's default severity. Disabling a rule resolves its
open findings with the resolution `rule-disabled`.

### Condition language

Built-in declarative rules and custom rules share one JSON condition language. A condition is
evaluated against a **resource document**: the resource's normalized config with `name`, `region`
and `tags` added at the top level.

| Form | Meaning |
| --- | --- |
| `{"all": [c, …]}` | Every child holds |
| `{"any": [c, …]}` | At least one child holds |
| `{"none": [c, …]}` | No child holds |
| `{"path": "p", "op": "o", "value": v}` | The value at `p` satisfies `o` |
| `{"path": "p", "some": c}` | `p` is an array with at least one element matching `c` (paths in `c` are relative to the element) |
| `{"path": "p", "every": c}` | Every element of the array at `p` matches `c` (true for an empty array) |

Paths are dotted (`publicAccessBlock.blockPublicPolicy`). `[0]` indexes an array. `[*]` fans out
over every element, and a leaf with a fan-out holds when **any** element satisfies it.

| Operators | |
| --- | --- |
| `eq`, `ne` | Equal or not equal. Numbers and numeric strings compare loosely. |
| `gt`, `gte`, `lt`, `lte` | Numeric comparison. False when either side is not a number. |
| `in`, `not_in` | The value is (not) one of `value`, an array |
| `contains`, `not_contains` | An array has the element, a string has the substring, or an object has the key |
| `matches` | Regular expression (string) |
| `starts_with`, `ends_with` | String prefix or suffix |
| `exists`, `not_exists` | The value is set, not null (no `value` needed) |
| `empty`, `not_empty` | Empty string, array or object, or missing |
| `older_than_days`, `newer_than_days` | A timestamp is more, or at most, `value` days old |

A rule's `condition` describes what a **passing** resource looks like. Its optional `scope` limits
which resources of the type the rule applies to. Each result carries **evidence**: the concrete
paths, actual values and expectations behind it. The finding page shows exactly which setting
failed.

### Custom rules

Responders write custom rules in the UI or through the API. In the UI, **Rules → New rule** shows a
sample configuration and a live preview. This rule is a stricter version of the built-in "only
ports 80 and 443" rule. It fails attached security groups that open anything but HTTPS to the
internet:

```json
{
  "title": "Security groups only expose HTTPS to the internet",
  "description": "Inbound rules open to 0.0.0.0/0 or ::/0 only allow TCP 443.",
  "provider": "aws",
  "resourceType": "aws.ec2.security-group",
  "severity": "high",
  "scope": { "path": "attachments", "op": "gt", "value": 0 },
  "condition": {
    "path": "ingress",
    "every": {
      "any": [
        { "path": "world", "op": "eq", "value": false },
        { "all": [
          { "path": "protocol", "op": "eq", "value": "tcp" },
          { "path": "fromPort", "op": "eq", "value": 443 },
          { "path": "toPort", "op": "eq", "value": 443 }
        ] }
      ]
    }
  },
  "remediation": {
    "console": "Remove the inbound rules that allow 0.0.0.0/0 on ports other than 443.",
    "cli": "aws ec2 revoke-security-group-ingress --group-id <group-id> --ip-permissions …"
  },
  "frameworks": { "pci-dss": ["1.3.1"], "soc2": ["CC6.6"] }
}
```

- `POST /api/v1/posture/rules/preview` with the same body runs the rule against the stored
  inventory without saving it. It returns `{evaluated, passing, failing, skipped, results}`.
- `POST /api/v1/posture/rules/custom` saves the rule and returns `{rule, evaluated}`. Its id is
  `custom-<slug of the title>`, for example
  `custom-security-groups-only-expose-https-to-the-internet`.
- `PUT /posture/rules/custom/:customId` edits the rule and `DELETE` removes it with its findings.
  `customId` is the database id in the saved rule, not its rule id.

Saving re-evaluates every scanned account. The request waits a few seconds for that and lets it
finish in the background on large inventories; `evaluated` is then false. `frameworks` keys must
be one of the nine framework ids, but the control ids under them are free text.

## Findings

A finding is in one of four states:

- **open**: the rule fails on the resource.
- **muted**: an accepted risk. Muted findings never count against scores and never page.
- **resolved**: it failed before and no longer does. The resolution is `passed` (fixed),
  `resource-deleted`, `rule-disabled` or `not-applicable` (the resource left the rule's scope).
- **pass**: it never failed.

A fixed finding that fails again reopens. The finding's timeline records each event: opened,
reopened, resolved, severity changes, new evidence after a configuration change, muted, unmuted,
mute expired, paged and notified.

**Muting** needs a reason. It can expire after a date or a duration; expired mutes reopen
automatically within a minute:

```http
POST /api/v1/posture/findings/mute
{"ids": ["…"], "reason": "Bastion is behind the VPN allow-list", "durationDays": 90}
```

Instead of `ids`, you can pass `query`, the same filters as the explorer, to mute every matching
finding (at most 5,000). `until` sets an exact expiry. `POST /posture/findings/unmute` takes `ids`
or `query`.

The **explorer** (`GET /posture/findings`) filters by:

- text: `q`;
- lifecycle: `state`, `severity`, `since`;
- where: `provider`, `account`, `region`, `resourceType`, `resource`;
- what: `rule`, `category`, `framework`;
- who: `owner`, `service`.

Filters take comma-separated values. The explorer also sorts, pages, groups by rule or resource
(`groupBy=rule|resource`) and exports CSV (`format=csv`).

### Risk

Collected resources carry risk context. A resource's risk score is the sum of its factors' points:

| Factor | When | Resource risk points |
| --- | --- | --- |
| Internet exposed | Running instances and VMs with a public IP and a firewall open to the internet. Public buckets, storage accounts, snapshots, disks and databases. Internet-facing load balancers. Public functions, function URLs, EKS endpoints, KMS keys and key vaults. Roles anyone can assume. Security groups, firewalls and NSGs in use that open ports to the internet. Kubernetes LoadBalancer services, external IPs, ingresses and the workloads behind them. | 30 |
| Sensitive data | A tag key or value mentions pii, phi, pci, hipaa, gdpr, cardholder, confidential, sensitive or restricted, or a data store's name does | 25 |
| Admin privileges | Administrator identities. Instances and functions running with an admin role. GCP VMs with the default service account and full API scope. Cluster-admin service accounts and bindings. | 25 |
| Production | `env`, `environment`, `stage`, `tier` or `deployment-environment` is prod, production, prd or live, or a Kubernetes namespace is named that way | 20 |

- **Severity raise**: when a resource is internet exposed **and** holds sensitive data or admin
  rights, each of its findings (except `info` ones) is raised one severity step above the rule's.
- **Risk score** of a finding: a base for its severity after any raise (critical 60, high 45,
  medium 30, low 15, info 5), plus 10 per factor, capped at 100. The explorer sorts by it by
  default.
- **Owner** comes from a resource's `owner`, `team`, `owning-team`, `owner-team`, `contact` or
  `maintainer` tag.
- **Service** comes from its `service`, `opsvorn-service`, `service-name`, `app`, `application`,
  `app.kubernetes.io/name` or `app.kubernetes.io/part-of` tag.

## Alerting and paging

After every scan, each new open, unmuted finding is processed **once**. A finding that did not page
is processed again if its severity rises.

- **Paging**: at or above `pageMinSeverity` (default critical), the finding pages a service
  through its escalation policy. Opsvorn uses the first service it finds:
  1. the resource's service tag, matched against the service catalog's on-call service or a
     service name;
  2. the account's service, set under **Settings → Accounts**;
  3. the default service in the CSPM settings.
- **Notifying**: findings at or above `notifyMinSeverity` (default high), and pages that found no
  service, are summarized in one notice to the configured channels.

A page's alert is titled `[CSPM] <rule title>: <resource>`. Its dedup key is
`cspm:<ruleId>:<provider resource id>`, hashed beyond 255 characters. Severities map critical →
critical, high → high, medium and low → warning, and info → info. The page **resolves itself** when
the finding is fixed or muted, its resource is deleted, its rule is disabled or deleted, or scanning
is disabled for the account. The finding page links to the alert and names the paged service.

Opsvorn also sends:

- **Change events**: when a configuration change opens or fixes findings, a `config` event lands in
  the events stream. It carries the diff and is tagged `source:cspm`, with the provider, account,
  resource type, region and owner.
- **A daily digest** to the channels after `digestHour` (UTC). It holds:
  - the posture score and its change since yesterday;
  - open findings by severity;
  - findings opened and resolved in the last 24 hours;
  - the riskiest resources.

## Compliance

Compliance scores are **resource based**:

- A resource is **evaluated** for a framework when at least one enabled rule mapped to the
  framework ran on it.
- It **complies** when none of those rules has an open, unmuted finding of low severity or above
  on it.
- **Score** = 100 × compliant resources ÷ evaluated resources.

A **control** passes when every rule mapped to it passes, fails when any of them has an open
failure, and has no data when none of them ran. One failing resource anywhere fails a control, so a
framework can have 85% of its resources compliant while most of its controls show a failure.

`GET /posture/compliance/:fw/report` renders a printable, self-contained HTML report with the
score, every control, its rules and failing resources. Add `?download=1` to save it as a file.
Print it to PDF from the browser.

## Identity risks and attack paths

**Identity** (`/cloud-security/identity`) lists principals across clouds and clusters: the AWS root
user, IAM users, roles and groups, Google members and service accounts, Azure principals, and
Kubernetes service accounts. For each one it shows:

- admin rights;
- MFA and last use;
- access keys, flagging stale ones (unused for, or older than, 90 days);
- **privilege-escalation paths**: 24 known AWS methods, for example `iam:PassRole` with
  `ec2:RunInstances`, or `iam:CreatePolicyVersion`;
- its risks, risk score and open identity findings.

A summary counts principals without MFA, stale keys, admins and escalation paths. It also counts
cross-account trusts without an external ID or MFA, resources made public by policy, Google
members with basic roles and Azure subscription owners.

AWS identity policies are evaluated with the AWS logic: an explicit deny wins, then any allow,
otherwise an implicit deny. Statements with a `Condition` might apply, so conditional allows count
(flagged) and conditional denies are ignored. This errs toward reporting risk.

**Attack paths** (`/cloud-security/attack-paths`) chain individually ordinary findings into a
route an outsider could take:

| Kind | Path |
| --- | --- |
| `exposed-compute-admin` | Internet-exposed instance with an admin role |
| `exposed-workload-cluster-admin` | Internet-exposed workload running as cluster-admin |
| `public-sensitive-data` | Publicly readable sensitive data |
| `vm-default-sa-full-scope` | Public VM with the default service account and full API scope |
| `public-function-admin` | Public function with an admin role |
| `console-user-no-mfa` | Console user without MFA who can become admin |
| `public-database` | Database reachable from the internet |
| `cross-account-admin` | Cross-account trust to an admin role without an external ID |

Each path shows the chain from the internet or another account to what an attacker gains, and
links the findings behind it.

## IaC scanning

IaC scanning runs the same rule catalog, built-in and custom, against changes before they are
deployed:

- **Terraform plans** (`terraform show -json`);
- **CloudFormation** templates (JSON or YAML, including the short `!Ref`/`!GetAtt` forms);
- **Kubernetes** manifests (multi-document YAML or JSON lists).

Facts a template cannot know (account-wide settings, runtime exposure, last use, values computed
at apply time) are marked unknown, and the rules that read them are skipped rather than guessed.
Terraform source (`.tf`) is rejected with instructions to send the plan instead.

Call it from CI with an API key that has the responder role. Fail the job on `exitCode` or
`passed`:

```sh
terraform plan -out plan.out && terraform show -json plan.out > plan.json
curl -sf -X POST \
  "https://opsvorn.example.com/api/v1/posture/iac/scans?failOn=high&repo=$GITHUB_REPOSITORY&branch=$GITHUB_REF_NAME&commit=$GITHUB_SHA" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @plan.json | jq -e '.passed' > /dev/null
```

- **Raw body**: send a plan, template or manifest as the body. CloudFormation and manifests in YAML
  use `Content-Type: application/yaml`. Options go in the query string: `name`, `path`, `failOn`,
  and the source fields `repo`, `branch`, `commit`, `pullRequest`, `url` and `ci`.
- **Several files**: send JSON instead:

  ```json
  {
    "name": "acme/infrastructure#482",
    "failOn": "high",
    "files": [
      { "path": "plan.json", "content": "<terraform show -json output>" },
      { "path": "k8s/api.yaml", "content": "<manifest>", "format": "kubernetes" }
    ],
    "source": { "repo": "acme/infrastructure", "pullRequest": "482", "commit": "9f2c1e7" }
  }
  ```

  A scan takes 1–500 files and 10 MB at most. `format` (`terraform-plan`, `cloudformation`,
  `kubernetes`) is detected when omitted.
- **Response**: `201` with the scan. It includes `passed`, `exitCode` (0 or 1), `counts` by
  severity, `findings` (rule, severity, resource address, file, line, message, evidence,
  remediation, frameworks), `resources`, `passedChecks` and parse `errors`.
- **Gate**: `failOn` (`critical`, `high`, `medium`, `low`, `info` or `none`; default `high`) is the
  lowest severity that fails the scan. A scan with parse errors and no resources fails too, unless
  `failOn` is `none`.

The UI (**Cloud security → IaC**) lists past scans. You can paste or upload a file to scan, and it
shows this CI snippet with your Opsvorn URL filled in.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `scanIntervalMinutes` | 360 | 15–10080 |
| `pageMinSeverity` | `critical` | A severity or `off` |
| `notifyMinSeverity` | `high` | A severity or `off` |
| `channelIds` | none | Notification channels for notices and the digest (up to 25) |
| `defaultServiceId` | none | Service paged when neither the resource nor the account names one |
| `digestEnabled`, `digestHour` | on, 8 | Daily digest, hour in UTC |
| `snapshotRetentionDays` | 90 | 7–730. Configuration history, scans and deleted resources. |
| `configChangeEvents` | on | Record change events |

Per account (`PATCH /posture/accounts/:id`): `enabled`, `serviceId` (the service its findings page)
and `owner` (the team accountable for it).

## API

All routes are under `/api/v1` and accept a session or an `Authorization: Bearer vgl_…` API key.

| Route | Role |
| --- | --- |
| `GET /posture/overview`: score and its change, trend, open findings by severity, provider and category, findings opened and resolved in 7 days, recent findings, riskiest resources, compliance, accounts and the attack path count | viewer |
| `GET /posture/meta`: frameworks, resource types with counts, condition operators and rule counts | viewer |
| `GET /posture/findings`: explorer (`format=csv`, `groupBy=rule\|resource`) | viewer |
| `GET /posture/findings/:id`: evidence, rule with remediation, timeline, resource config and tags, related findings and alert | viewer |
| `POST /posture/findings/mute`, `POST /posture/findings/unmute` | responder |
| `GET /posture/resources`, `GET /posture/resources/:id`: inventory, with config, relationships, findings, config history and telemetry links | viewer |
| `GET /posture/identity`, `GET /posture/attack-paths` | viewer |
| `GET /posture/compliance`, `GET /posture/compliance/:fw`, `GET /posture/compliance/:fw/report` | viewer |
| `GET /posture/rules`, `GET /posture/rules/:ruleId` | viewer |
| `PATCH /posture/rules/:ruleId`: enable, disable or re-grade | responder |
| `POST /posture/rules/preview` | viewer |
| `POST /posture/rules/custom`, `PUT` and `DELETE /posture/rules/custom/:customId` | responder |
| `GET /posture/iac/scans`, `GET /posture/iac/scans/:id` | viewer |
| `POST /posture/iac/scans` | responder |
| `GET /posture/accounts`, `GET /posture/accounts/:id`, `GET /posture/scans` | viewer |
| `POST /posture/accounts/:id/scan` | responder |
| `PATCH /posture/accounts/:id` | admin |
| `GET /posture/settings` | viewer |
| `PUT /posture/settings` | admin |

Writes are recorded in the audit log.

## Data model

| Table | |
| --- | --- |
| `posture_settings` | Singleton settings row |
| `posture_accounts` | Scan targets: `cloud:<id>` for connected cloud accounts, `k8s:<cluster>` for clusters. Stores enabled, service, owner, schedule, last scan, open findings and score. |
| `posture_resources` | Current inventory: config, tags, relationships, owner, service, exposure and risk. Deleted resources are kept for the retention period. |
| `posture_snapshots` | Configuration history: one row per created, changed or deleted resource, with the diff |
| `posture_findings` | Latest evaluation of each rule on each resource: state, severity, risk, evidence, resolution, mute and alert |
| `posture_finding_events` | Finding timelines |
| `posture_rule_settings` | Per-rule overrides (enabled, severity) |
| `posture_custom_rules` | Custom rules |
| `posture_scans` | Scan runs with counts and per-area errors |
| `posture_iac_scans` | IaC scans (the latest 500 are kept) |
| `posture_trend` | Daily score and open-finding counts (400 days) |

Background loops run only on the leader instance:

- the scheduler, every minute;
- mute expiry, every minute;
- the digest check, every 5 minutes;
- retention, hourly. It prunes history, marks scans left running by a crashed process as failed
  after 6 hours, and trims the trend and IaC scans.

## Demo and development

`pnpm demo` includes CSPM data from `scripts/demo-cspm.ts`. For CSPM alone, run it in memory:

```sh
PORT=4038 pnpm --filter @opsvorn/server exec tsx scripts/dev-cspm.ts
# sign in as dev@example.com / opsvorn-dev-pass
```

The demo connects four **fixture clouds**:

- AWS `acme-prod`, Google Cloud `acme-analytics`, Azure `acme-corp` and the `prod-eks` cluster:
  334 resources in all, collected by the real collectors over the fake transport;
- two scans, eight days ago and now, so findings have history and configuration diffs;
- a month of score history;
- an accepted risk (a 90-day mute on the bastion's public IP);
- the customer PII bucket that went public, which pages **Checkout**;
- a failed IaC gate on `acme/infrastructure#482`.

## Limits

- No agentless vulnerability scanning of disks or images. CSPM covers configuration only.
- The compliance report is HTML; use the browser to print it to PDF.
- Azure principals show object ids, not display names (resolving names needs Microsoft Graph).
- Kubernetes rules also judge system namespaces; mute or disable what does not apply.
- IaC:
  - Terraform must be a plan, not HCL source.
  - Account-wide settings, such as the S3 account public access block, are unknown in templates.
  - Cross-account trust and `!Sub` ARNs are not resolved.
  - Terraform plan findings have no line numbers.
- A custom rule keeps the id it was created with when its title changes.
- An account enabled in Settings waits up to a minute for its first scheduled scan; use
  **Scan now** to start at once.
