# Cloud map

The cloud map shows what exists across your cloud accounts, clusters and hosts, how it connects,
what changed, and what is unhealthy, expensive or insecure. It is an always-current architecture
diagram generated from cloud inventories and telemetry, plus a searchable resource catalog.

- **Resource catalog.** Every few minutes Opsvorn collects resources and relations from all sources.
  It stores them as versioned snapshots. Every difference (a resource created, deleted, or with
  changed attributes or tags) becomes a change event on the shared timeline.
- **Diagrams.** A deterministic server-side layout engine draws the catalog four ways: a blueprint
  (accounts, regions, VPCs and subnets as containers), an isometric projection of the same layout, a
  host map coloured by a metric, and a service view (a service with the infrastructure it runs on
  and depends on).
- **Overlays.** Health (monitors, alerts, hosts, databases), cost (billing data), security
  (exposure, encryption, SIEM signals), recent changes and a host metric.
- **Time travel.** Any day of the last 90 can be viewed as it was.
- **Rules** page on-call or notify when resources appear or vanish outside change management, miss
  required tags, or become reachable from the internet.
- **Saved diagrams** can be edited and annotated. They support planned resources, a monthly cost
  estimate and a "what if this goes away" impact view.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/cloudmap/` | Source and overlay registries, collection and diffing, the layout engine, queries, overlays and rules |
| `telemetry/cloudmap/sources/` | Built-in sources: uploaded inventories, AWS, Database Monitoring, hosts, APM |
| `apps/server/src/api/cloudmap.ts` | REST API under `/api/v1/cloud-map` |
| `apps/server/src/shared/cloudmap.ts` | Types shared with the web app (`@shared/cloudmap`): resource types, edge kinds, group levels, overlays, rules, diagrams, price hints |
| `apps/server/src/db/schema.ts` | `cloud_resources`, `cloud_resource_versions`, `cloud_resource_edges`, `cloud_resource_changes` and the `cloudmap_*` tables (the cloudmap section) |
| `apps/web/src/pages/cloud-map/` | The UI under `/cloud-map`: Map, Resources, Changes, Rules, Diagrams and Sources |
| `apps/server/test/cloudmap-*.test.ts` | Tests: `cloudmap-unit` (normalizing, merging, diffs, exposure, the three layouts with golden coordinates and aggregation, the service graph), `cloudmap-collect` (source registry, snapshots, change events, the span-to-infrastructure join), `cloudmap-api` (inventories, rules, catalog, maps, diagrams, access), `cloudmap-demo` (the demo seed) |
| `apps/server/scripts/demo-cloudmap.ts`, `scripts/dev-cloudmap.ts` | Demo seed and dev server |

```mermaid
flowchart LR
  F[(cloudmap_fixtures<br>uploaded inventories)] --> C
  AWS[AWS accounts<br>Resource Groups Tagging API] --> C
  DBM[(dbm_instances)] --> C
  H[(hosts)] --> C
  APM[(spans<br>service map, placement)] --> C
  X[Registered sources] --> C
  C[collect: every source in parallel<br>normalize → merge by id and alias] --> D[diff with the current snapshot]
  D --> V[(cloud_resources · versions · edges)]
  D --> CH[(cloud_resource_changes)]
  CH --> EV[change events<br>kind config, source cloudmap]
  CH --> R[Rules] -->|createAlert / notices| N[On-call · channels]
  V --> L[Layout engine<br>blueprint · isometric · host map · service]
  O[Overlays<br>health · cost · security · changes · metric] --> M
  L --> M[GET /cloud-map/map]
  M --> UI[/cloud-map]
```

## Using it

Open **Cloud map** in the sidebar (`/cloud-map`). The tabs are:

- **Map.** The diagram, with these controls:
  - the **view** switcher: Blueprint, Isometric, Host map, Service;
  - **group by**, with up to six levels or a preset:
    - levels: account, region, zone, VPC, subnet, cluster, namespace, provider, category, type,
      service, owner or any tag (`tag:env`);
    - presets: Network, Availability, Kubernetes, Ownership;
  - **filters**: provider, category, type, region, account, owner, tag, untagged, no owner;
  - **search**, which highlights matches and dims the rest;
  - **overlays**, a **time slider** for past days, a minimap and a legend.

  Groups with more than 10 resources of one type collapse into one node ("14 Lambda functions").
  Click such a node to expand it. Click any resource to open its detail panel:
  - attributes, tags, owner and sources;
  - relations, change history and health reasons;
  - findings and cost;
  - links to its metrics, host, logs, traces, APM service, catalog entry, database, cost and change
    history;
  - **What breaks if it fails** (**Analyze**): what depends on it, directly or transitively, and
    which on-call services would be paged if it went away.

  **Export** downloads SVG, PNG or JSON, copies a link that restores the exact view, or saves the
  view as a diagram. Every setting lives in the URL, so links are shareable.
- **Resources.** The catalog:
  - search by name, id or tag, with the same filters as the map;
  - show deleted resources and sort;
  - shortcuts to resources missing required tags or without an owner.
- **Changes.** Every created, deleted and changed resource, with the exact fields that moved and a
  per-day chart. Filter by action, provider, type or text.
- **Rules.** Infrastructure alert rules (see [Rules](#rules)).
- **Diagrams.** Saved diagrams and the editor (see [Saved diagrams](#saved-diagrams)).
- **Sources.** What each source reported in its last run, its errors, **Collect now**, uploaded
  inventories and how to connect more.

Viewers can see everything. Responders can collect, and manage rules and diagrams. Admins manage
uploaded inventories.

## Views

| View | Layout |
| --- | --- |
| Blueprint | Nested containers, one per group level (default account › region › VPC › subnet), with resources packed in rows by type and name. Edges are routed orthogonally around containers. Workloads (pods, deployments, APM services) are shown when grouping by cluster, namespace or service, or with `workloads=true` |
| Isometric | The blueprint layout projected to 3D. Block height encodes the metric overlay or the cost |
| Host map | One hexagon per host (hosts, EC2, Compute Engine, Azure VMs, Kubernetes nodes), grouped by tags (default `tag:env` › `tag:team`) and filled by CPU, memory, load, disk or network |
| Service | A layered left-to-right graph around one service: its callers, its dependencies (databases, caches, queues, external APIs), the deployments, pods and hosts it runs on, and the cloud resources behind them. Needs APM traces |

The layout is deterministic. The same resources always get the same coordinates, and positions
depend only on ids, names and the group tree, never on the order sources report in. Above 600
nodes (4,000 on the host map), more types are aggregated and then the rest is hidden, and the
response says how many.

## Sources

A source reports everything it currently sees: resources and the edges between them. The runtime
collects all sources every 5 minutes (and on **Collect now**). It merges what they report and diffs
the result with the current snapshot. The rules for merging and diffing:

- **Merging.** Resources that share an id or an alias are one resource. Per field, the source with
  the lowest `priority` wins; tags and attributes are unioned. Edges and container fields (`vpc`,
  `subnet`, `cluster`, `namespace`, `parentId`) may reference any alias. Edges to unknown resources
  are dropped.
- **Deletion.** A resource no source reports any more is deleted. A source that throws or times out
  keeps its resources as they were.
- **Changes.** Changes to tracked fields, tags and `attrs` become versions and change events. Keep
  volatile values (metrics, timestamps) out of `attrs`. Resources reported only by `derived`
  sources (APM) come and go with traffic and produce no change events.
- **History.** History is kept for 90 days. The time slider and `?at=` read the version valid at
  that time.

The change events have `kind: config` and `source: cloudmap`, with these tags: `action`,
`resource_type`, `resource_id`, `provider`, `region`, `account` and `exposure: public`. They link
to the resource. Public exposures sort first. Past 200 changes in one collection, a single summary
event is written.

### Built-in sources

| Id | Priority | Reads | Resource ids |
| --- | --- | --- | --- |
| `fixtures` | 10 | Enabled uploaded inventories (`cloudmap_fixtures`) | As uploaded |
| `aws` | 20 | Connected AWS accounts (Data sources › Cloud › AWS) with polling and **Collect resources** on. Uses the Resource Groups Tagging API (`GetResources`) in every polled region, typed from the ARN, and cached for 10 minutes | ARNs. `aws:account:<id>` for accounts |
| `posture` | 25 | Resources of the enabled cloud accounts Cloud security scans (`posture_resources`): accounts, projects and subscriptions, instances, disks, networks, security groups, databases, buckets, keys, functions and clusters, with their security groups, attached disks, roles and log destinations as edges. Identities, policies and Kubernetes objects are left out. Exposure and encryption settings are not copied: the posture findings report them | As scanned: ARNs, `//…googleapis.com/…` self links, lowercased ARM ids. The AWS account id, `gcp:project:<id>` and the Azure subscription id for accounts. Instances are aliased by instance id and `host:<instance id>`, EKS clusters by name |
| `kubernetes` | 30 | Objects the cluster agent watches (`k8s_objects`): clusters, namespaces, nodes, Deployments, StatefulSets, DaemonSets, CronJobs, Jobs (except those a CronJob runs), pods, Services, Ingresses and volume claims | The APM ids below. `host:<node>` for nodes (aliased by the cloud instance their provider id names), `k8s:svc:`, `k8s:ingress:`, `k8s:pvc:`, `k8s:cronjob:` and `k8s:job:<c>/<ns>/<name>`. A StatefulSet or DaemonSet named like a Deployment gets `k8s:sts:` or `k8s:ds:`. Every object is aliased by its posture id, `k8s://<c>/<Kind>/<ns>/<name>` |
| `dbm` | 40 | Instances monitored by Database Monitoring | `dbm:<instance id>`. Aliases: host, `host:port` and the `postgresql:<db>` name traces use |
| `hosts` | 50 | The host inventory: agents, cloud pollers (EC2, Compute Engine and Azure VMs from the cloud integrations) and telemetry. Hosts not seen for 24 hours are gone | EC2 instance ARN when known, else `host:<name>`. Always aliased `host:<name>` |
| `apm` | 60, derived | Services and dependencies from traces (6 hours). Placement comes from span resource attributes of the last 15 minutes: `host.name`, `k8s.cluster.name`, `k8s.namespace.name`, `k8s.deployment.name` (or statefulset or daemonset), `k8s.pod.name`, `k8s.node.name`, `cloud.resource_id`, `cloud.region`, `cloud.availability_zone`, `cloud.account.id` | `apm:service:<name>`, `apm:database:<name>`, `k8s:cluster:<c>`, `k8s:ns:<c>/<ns>`, `k8s:deploy:<c>/<ns>/<name>`, `k8s:pod:<c>/<ns>/<pod>` |
| `network` | 70, derived | Network flows of the last hour (NetFlow, IPFIX, sFlow, VPC flow logs). Per protocol and port, the end with more peers is the server; between two ends with one peer each, the direction with more bytes is the responses. Ends resolve against the catalog of the previous collection by host name, then IP (`privateIp`, `publicIp`, `ip`, DNS names), then endpoint name. Conversations under 1 MB are not drawn | Edges only: `calls` from client to server, with the ports used (`attrs.ports`, such as `tcp/5432`) |

How sources join up:
- An EC2 host reported by the agent merges with the same instance from the AWS inventory and from
  posture scans.
- A service's spans place it on its pods, nodes and hosts (`runs_on` edges). The cluster agent adds
  the workloads, Services, Ingresses and claims around them, with the same ids.
- A Kubernetes node merges with the cloud instance its provider id names (`aws:///<zone>/i-…`,
  `gce://<project>/<zone>/<name>`, `azure:///subscriptions/…`), and an EKS cluster with the
  cluster of the same name.
- A database monitored by Database Monitoring merges with the database the traces call.
- Network flows connect any of these by their addresses: a pod calling a database instance, a
  host calling a Service's cluster IP. A resource gets its flow edges one collection after it
  first appears.
- The catalog supplies owners and on-call services for impact and health, and
  `cost_items.resource_id` feeds the cost overlay.

### Connecting each source

- **AWS.** Connect the account under **Data sources › Cloud › AWS** and keep **Collect resources**
  on. The Tagging API lists only resources that are, or were, tagged. `scripts/dev-aws.ts` runs a
  fake account for local work.
- **Hosts.** Install the Opsvorn Agent, or enable the cloud integrations that report VMs as hosts.
  Host tags `region`, `availability-zone`, `team` and `env`, and the cloud metadata (provider,
  region, instance type), place them on the map.
- **APM.** Send traces (OTLP, Datadog or Zipkin) with the resource attributes listed above. The
  OpenTelemetry Kubernetes and resource detectors set them.
- **Databases.** Add the database under Database Monitoring.
- **Kubernetes.** Install the cluster agent (Infrastructure › Kubernetes). Name the cluster as the
  traces do (`k8s.cluster.name`) and, on EKS, as the EKS cluster.
- **GCP, Azure and more of AWS.** Connect the account under Cloud security. Every enabled cloud
  account it scans is on the map, with its open findings in the security overlay.
- **Network flows.** Send NetFlow, IPFIX, sFlow or VPC flow logs (Network › Flows).
- **Anything else.** Upload an inventory (below), or register a source.

### Uploaded inventories

Use these for providers Opsvorn does not poll yet, for on-premises inventories, for exports from
Terraform state or a CMDB, and for demos. Upload them on the Sources tab, or with
`POST /api/v1/cloud-map/fixtures` and `{"name", "enabled", "data"}`. The body limit is 32 MB, and
the file may be a bare array of resources. An upload is validated in full (an id, a provider and a
type on every resource; a known kind on every edge) and collected immediately.

```json
{
  "resources": [
    { "id": "arn:aws:ec2:us-east-1:123456789012:vpc/vpc-0a1", "provider": "aws", "type": "aws.vpc", "name": "prod", "account": "123456789012", "region": "us-east-1", "aliases": ["vpc-0a1"] },
    { "id": "arn:aws:rds:us-east-1:123456789012:db:orders", "provider": "aws", "type": "aws.rds.instance", "name": "orders",
      "account": "123456789012", "region": "us-east-1", "zone": "us-east-1a", "vpc": "vpc-0a1",
      "tags": { "team": "payments", "env": "prod", "service": "orders" },
      "attrs": { "engine": "postgres", "instanceClass": "db.r6g.large", "publiclyAccessible": false, "storageEncrypted": true } }
  ],
  "edges": [
    { "from": "apm:service:orders", "to": "arn:aws:rds:us-east-1:123456789012:db:orders", "kind": "uses" }
  ]
}
```

These are the resource fields (`ResourceInput` in `shared/cloudmap.ts`):

- `id`: stable. Use an ARN, a self link, an ARM id or `host:<name>`.
- `provider`: `aws`, `gcp`, `azure`, `k8s`, `onprem`, `apm`, `external` or any other name.
- `type`: see `RESOURCE_TYPES`. An unknown type is drawn with a generic icon.
- Optional: `name`, `account`, `region`, `zone`, `vpc`, `subnet`, `cluster`, `namespace` and
  `parentId`.
- `service`: defaults to the `service` tag.
- `owner`: defaults to the `team` or `owner` tag. The resource panel and the impact view fall back
  to the owner of the service's catalog entry.
- `tags`, `attrs` and `aliases`.

Edge kinds:

| Kind | Direction |
| --- | --- |
| `contains` | parent → child |
| `runs_on` | workload → host or node |
| `calls` | caller → callee |
| `routes` | load balancer, DNS or CDN → target |
| `uses` | consumer → database, queue or bucket |
| `attached` | security group → instance |
| `replicates` | primary → replica |

The security overlay and the exposure rule read these attributes:
- `ingress`: `[{cidr|cidrs, port|fromPort}]`;
- `public`, `publicAccess`, `publiclyAccessible`, `acl: "public-read"` and `publicIp`;
- `encrypted`, `storageEncrypted` and `encryption: "none"`.

### Plugging in a source

Register a `ResourceSource` once at startup. Do it from your area's routes or runtime `start`, or
add it to `BUILTIN_SOURCES` in `telemetry/cloudmap/sources/index.ts`.

```ts
import { registerResourceSource } from '../cloudmap/registry';

registerResourceSource({
  id: 'gcp',                // [a-z0-9][a-z0-9_.-]*, unique
  label: 'Google Cloud projects',
  priority: 20,             // cloud inventories 20, posture 25, Kubernetes 30, databases 40, hosts 50, APM 60, flows 70
  timeoutMs: 60_000,
  async collect(ctx, { now, signal, force }) {
    // Everything the source sees now (not a delta). Throw on failure: the resources are kept.
    return {
      resources: [{ id: '//run.googleapis.com/projects/p/locations/us-central1/services/web', provider: 'gcp', type: 'gcp.run.service', name: 'web', account: 'p', region: 'us-central1' }],
      edges: [],
    };
  },
});
```

`registerResourceSource` returns an unregister function, which is useful in tests. Use `force`
(set on **Collect now**) to skip any cache, and stop when `signal` aborts. Each source's last run
(counts, duration, error) shows on the Sources tab and at `GET /cloud-map/sources`.

## Overlays

`GET /cloud-map/map?overlays=health,cost,security,changes,metric` returns one value per resource on
the map. Registered sources key their values by resource id or by any alias. Ids, aliases, short
ids, names, IPs and DNS names are resolved when unambiguous. A failing overlay or source is logged
and skipped.

- **Health.** The worst status wins, and the reasons are listed worst first. The inputs:
  - **Monitors** (down → critical, degraded → warn, up → ok) are matched to resources by:
    1. tags `resource:<id or alias>` (`resource_id:` and `arn:` work too), `host:<name>` and
       `service:<APM service>`;
    2. otherwise the host in `config.url`, `hostname` or `host`;
    3. otherwise the APM services whose catalog entry pages the monitor's on-call service.
  - **Open alerts** (critical and high → critical; warning, info and acknowledged → warn) are
    matched through:
    1. the dedup key `cloudmap:<resource>` or `cloudmap:<rule id>:<resource>`;
    2. `meta.resource`, `resourceId`, `arn`, `host`, `hostname` or `service`;
    3. the alert's monitor;
    4. otherwise its on-call service's APM services.

    To make a page land on a resource, set `meta.resource` to its ARN.
  - **Hosts**: not reporting → critical, late → warn, muted → unknown.
  - **Databases** with collection errors.
  - Kubernetes objects the cluster agent reports unhealthy, such as pods in CrashLoopBackOff
    and nodes that are not ready (critical or warn).
  - Registered `HealthOverlaySource`s.
  - A critical APM service also marks the deployments, pods and hosts it runs on as warn.
- **Cost.** The last 30 days of `cost_items` (effective cost) per `resource_id`, plus registered
  `CostOverlaySource`s. The isometric view raises blocks by cost.
- **Security.**
  - Built-in exposure findings: ingress open to `0.0.0.0/0` or `::/0` is high, or low on ports 80
    and 443 only; public flags, public ACLs and public IPs.
  - Unencrypted storage is medium.
  - Open SIEM signals of the last 7 days, matched by their entities.
  - Open posture findings (failing and not muted) of enabled Cloud security accounts, Kubernetes
    objects included. Each links to its finding.
  - Registered `SecurityOverlaySource`s.
- **Changes.** Resources changed in the `changeHours` (default 24) before now, or before the
  viewed day. They pulse on the map.
- **Metric.** A host metric: `cpu`, `mem`, `load`, `disk`, `netIn` or `netOut` (`metric=`).

Register overlay sources the same way as resource sources:

```ts
import { registerCostOverlaySource, registerHealthOverlaySource, registerSecurityOverlaySource } from '../cloudmap/registry';

registerSecurityOverlaySource({
  id: 'scanner',
  label: 'Vulnerability scanner',
  async findings(ctx, resources, { now }) {
    return new Map([['arn:aws:ec2:us-east-1:111122223333:instance/i-0abc', [{ id: 'scanner:42', title: 'OpenSSL 3.0.1 (CVE-2022-3602)', severity: 'high', source: 'scanner', href: '/security/vulnerabilities/42' }]]]);
  },
});
registerCostOverlaySource({ id: 'k8s-cost', label: 'Kubernetes cost allocation', async costs() { return new Map([['k8s:deploy:shop/prod/checkout', { monthly: 812.4, currency: 'USD' }]]); } });
registerHealthOverlaySource({ id: 'aws-health', label: 'AWS Health', async health() { return new Map([['i-0abc', { status: 'warn', reasons: ['Scheduled retirement on 2026-01-04'] }]]); } });
```

## Rules

Rules run every minute over what the collector saw. There are three kinds:

| Kind | Fires when |
| --- | --- |
| `unmanaged_change` | A resource is created or deleted (`actions` can include `changed`) with no change-management event within `windowMinutes` (default 30). Change management means a `deployment` change event, an event from CI, CD or IaC sources (GitHub, GitLab, Jenkins, Terraform, Pulumi, CloudFormation, Argo CD, Spinnaker, ServiceNow…), or a change event tagged `change_request`, `pipeline` or `terraform_run`. Events count when they are for the same service or for no service. The rule waits out the window before deciding |
| `untagged` | A resource in scope lacks one of `requiredTags` (default `team`, `env`). Fires once per resource, and the page resolves when the tags appear or the resource goes away. Telemetry-derived resources and pods are exempt |
| `public_exposure` | A resource becomes reachable from the internet (see the attributes above), for example a security group opened to `0.0.0.0/0` |

- **Scope.** A rule can be limited to providers, types, accounts and regions.
- **Paging.** A rule with an on-call service pages it through `createAlert`:
  - one alert per resource, with dedup key `cloudmap:<rule id>:<resource id>`;
  - severity: critical → critical, high → high, low → warning.
- **Notices.** Selected channels get notices.
- **Volume cap.** At most 25 resources fire per rule and run, as a storm cap. Untagged rules fire
  the rest on later runs. Change-based rules skip the rest, but **Test** still lists them.
- **Test** shows what a saved rule would fire for today: the last 7 days of changes, or the
  resources violating now. **Preview** does the same for an unsaved rule. Neither has side
  effects. **Run now** evaluates immediately.

## Saved diagrams

Save any map view as a diagram with **Export › Save as diagram…** on the map. A diagram keeps the
view, group levels, filters and overlays. It also stores:

- **Moved nodes.** Drag resources to new positions, which override the automatic layout.
- **Notes.** Free-standing notes, or notes pinned to a resource, which follow its node.
- **Planned resources.** Resources that do not exist yet, drawn from a type list and optionally
  given a monthly cost.
- **Hidden resources.**

The editor works on the blueprint and service views. It tracks unsaved changes and asks before
you leave. Name and description save immediately. **Duplicate** copies the diagram, including
unsaved changes. Viewers see diagrams read-only.

The **estimate** prices what the diagram draws:
- resources with cost data use their actual 30-day cost;
- others use a rough on-demand list-price hint for the type (`PRICE_HINTS`);
- planned resources use their override or the hint.

Each line says which basis it used. Hidden resources are excluded. The panel works on every view.

**What if** ("What breaks if it fails" in the resource panel, `GET /cloud-map/impact?id=`) follows the
dependency edges backwards from a resource, and lists what would be affected, the services
involved and the on-call services that would be paged. Callers, workloads running on it, users,
routers, attachments, replicas and contained resources all count.

## API

All routes are under `/api/v1` and accept a session or an API key. A scoped key needs
`telemetry.read` to read, and `telemetry.write` to change things. Times (`at`, `from`, `to`,
`before`) accept ISO strings or epoch milliseconds. List parameters accept repeated keys or
comma-separated values. Tag filters are `tag=key:value`, `tag=key` (has the tag) or `tag=-key`
(lacks it).

| Route | Role | Does |
| --- | --- | --- |
| `GET /cloud-map/summary` | viewer | Counts by provider and category, untagged, without owner, changes in 24 hours, last collection |
| `GET /cloud-map/sources` | viewer | Each source's last run: counts, duration and error |
| `GET /cloud-map/resources` | viewer | The catalog, with filters `q`, `provider`, `category`, `type`, `region`, `account`, `owner`, `service`, `tag`, `untagged`, `noOwner` and `ids`, plus `at`, `deleted`, `sort` (name, type, changed, created), `limit` and `offset`. Returns `{resources, total, facets}` |
| `GET /cloud-map/resource?id=` | viewer | Detail: the resource, relations, changes, health, findings, cost and links. Any alias works as `id` |
| `GET /cloud-map/impact?id=` | viewer | What-if impact (`ImpactResponse`) |
| `GET /cloud-map/map` | viewer | The laid-out map (`MapResponse`). Parameters: `view`, `groupBy` (or `preset`), the filters, `overlays`, `metric`, `at`, `expand`, `workloads`, `focus` (the service view's service), `aggregateAbove` and `changeHours` |
| `GET /cloud-map/changes` | viewer | Changes, newest first: `from`, `to`, `resource`, `action`, `type`, `provider`, `q`, `limit` and `cursor`. Returns `{changes, next}` |
| `GET /cloud-map/timeline?days=` | viewer | Changes per day and action (up to 90 days) |
| `GET /cloud-map/export` | viewer | The JSON graph (resources and edges) as a download, with the filters and `at` |
| `POST /cloud-map/estimate/evaluate` | viewer | `{resourceIds?, planned?}` → `{currency, total, lines}` |
| `POST /cloud-map/collect` | responder | Collects every source now and returns the summary |
| `GET/POST/PATCH/DELETE /cloud-map/fixtures[/:id]` | admin (list: viewer) | Uploaded inventories. Writes return `{collected}` |
| `GET/POST/PATCH/DELETE /cloud-map/rules[/:id]` | responder (read: viewer) | Rules: `{name, kind, enabled, config: {scope, actions, windowMinutes, requiredTags}, serviceId, channelIds, severity}` |
| `POST /cloud-map/rules/preview` | responder | The hits of an unsaved rule |
| `POST /cloud-map/rules/:id/test`, `/run` | responder | Dry run, or evaluate now |
| `GET/POST/PATCH/DELETE /cloud-map/diagrams[/:id]` | responder (read: viewer) | Saved diagrams: `{name, description, config: {view, groupBy, filters, overlays, positions, notes, planned, hidden}}` |

These are the web UI's URL parameters. A shared link reproduces the view:
- `view`, `groupBy`, `preset`, `overlays`, `metric` and `fill`;
- `hours`, `at` (a `YYYY-MM-DD` day), `expand`, `workloads` and `focus`;
- `q` and the filters;
- `resource`, which opens the detail panel.

## Limits

Per source and collection:
- 50,000 resources and 100,000 edges;
- ids up to 512 characters;
- 64 tags;
- 8 KB of serialized `attrs` per resource;
- 16 aliases.

Sources time out after 60 seconds unless they set `timeoutMs`. History is kept for 90 days.

## Development

```sh
PORT=4052 pnpm --filter @opsvorn/server exec tsx scripts/dev-cloudmap.ts
```

This starts Opsvorn in memory with the cloud map demo, and you sign in as `dev@example.com` /
`opsvorn-dev-pass`. The demo includes:
- Acme's AWS and Google Cloud inventory, as an uploaded inventory standing in for polling. It is
  replayed over six days:
  - a production VPC with public, app and data subnets in three AZs, a load balancer, EKS node
    groups, RDS, ElastiCache, SQS, DynamoDB, S3, Lambda and CloudFront;
  - BigQuery, Cloud Run and Cloud Storage;
  - a reindex fleet, a Terraform apply, two deploys, a bastion security group opened to
    `0.0.0.0/0` and an untagged debug box, so the catalog has history and diffs;
- three rules: public exposure pages the Security service, and unmanaged changes and missing tags
  notify the ops webhook;
- a CloudWatch alarm on `payments-db` paging Payments, so the database shows as unhealthy;
- the shop's traces, host metrics and deploys, so services, pods and hosts join the resources they
  run on;
- database monitoring and 90 days of bills, for the health and cost overlays;
- a saved diagram of the payments data tier, with notes and planned resources.

Set `OPSVORN_DEV_TELEMETRY=0` for a faster start without telemetry. `pnpm demo` seeds the
inventory, rules and alarm through the `seed` export of `scripts/demo-cloudmap.ts`.
