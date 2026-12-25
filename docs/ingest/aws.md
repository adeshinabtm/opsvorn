# AWS

Opsvorn takes telemetry from AWS in the forms AWS already sends it, so no agent is needed:

- **CloudWatch metrics.** A CloudWatch metric stream delivers them through Amazon Data Firehose. Alternatively, Opsvorn polls them with `GetMetricData` every 1 or 5 minutes.
  - Each CloudWatch statistic set is stored as one series, which answers average, sum, minimum, maximum and sample count.
  - Metric names and tags match Datadog's AWS integration, so dashboards and monitors carry over.
- **CloudWatch Logs.** Subscription filters (or an account-level subscription policy) deliver them through a second Firehose stream.
  - Lambda `REPORT` lines also become enhanced metrics: invocations, duration, memory, cold starts and estimated cost.
  - VPC flow logs and CloudTrail trails are parsed into structured fields.
- **Changes.** CloudTrail management writes and EventBridge events become change events, shown on the event timeline and as chart overlays. They cover:
  - ECS, CodeDeploy, Elastic Beanstalk and Amplify deployments;
  - CodePipeline runs;
  - EC2 and Auto Scaling instance changes;
  - AWS Health.

  Everything else from EventBridge is stored as logs.
- **CloudWatch alarms.** Through SNS or EventBridge, they open and resolve alerts on an Opsvorn service and page its on-call.
- **EC2 instances** appear in the infrastructure host list.
- **Resource tags** from the Resource Groups Tagging API are added to metrics and logs, and can limit what is polled.

One CloudFormation stack per region sets all of this up. The same setup also comes as a Terraform module and as an AWS CLI script. The setup wizard in **Data sources → Cloud → AWS** fills in your address, keys and choices, and estimates what each choice adds to the AWS bill.

```mermaid
flowchart LR
  subgraph aws[Your AWS account, per region]
    MS[CloudWatch metric stream] --> FM[Data Firehose: metrics]
    CWL[CloudWatch Logs subscriptions] --> FL[Data Firehose: logs]
    EB[EventBridge rules] --> AD[API destination]
    AL[CloudWatch alarms] --> SNS[SNS topic]
    ROLE[Read-only IAM role]
  end
  FM -->|POST /aws/firehose| V[Opsvorn]
  FL -->|POST /aws/firehose| V
  AD -->|POST /aws/events| V
  SNS -->|POST /api/v1/integrations/token/cloudwatch| V
  V -->|AssumeRole, ListMetrics, GetMetricData, DescribeInstances, GetResources| ROLE
```

Contents:

- [Set up](#set-up): the wizard; the templates without the UI; polling accounts; alarms; change events; ECS, EKS and Lambda.
- [What it costs in AWS](#what-it-costs-in-aws)
- [Reference](#reference): endpoints, Firehose deliveries, and how metrics, logs, change events and alarms are mapped.
- [Limits](#limits), [Troubleshooting](#troubleshooting), [Throughput](#throughput), [What is verified](#what-is-verified), [Known gaps](#known-gaps)

## Set up

### With the setup wizard

Open **Data sources → Cloud → AWS** and choose **Set up**. Creating accounts and keys needs the admin role. The wizard has seven steps:

1. **Choose what to collect.** A cost estimate updates as you choose. The options are:
   - **Metrics.** How they reach Opsvorn: **Metric Streams** (recommended) or **Polling**. For a stream, also pick:
     - the format, OpenTelemetry 1.0 or JSON;
     - the namespaces: all, only some, or all except some;
     - whether to add latency percentiles.
   - **Logs.** Up to 10 log groups or every log group, with an optional filter pattern.
   - **Alarms → paging.**
   - **Change events**, optionally with **CloudTrail write calls**.
   - **Hosts and tags.**
   - The regions and the stack name.
2. **Opsvorn address and ingest key.** The public https address that AWS posts to, and the ingest key that Data Firehose and EventBridge send with every delivery. You can pick an existing key or create one. The key stays in the browser tab and is filled into the commands.
3. **Route alarms to on-call.** Pick the service the alarms page, or create one. The wizard creates the service's CloudWatch integration key. You can also choose a fixed severity and what `INSUFFICIENT_DATA` does.
4. **Read-only role.** This step applies when Opsvorn polls or collects hosts and tags. It shows the role's trust policy, which names Opsvorn's AWS principal and requires the account's external ID, and its permissions.
5. **Deploy.** The setup as CloudFormation, Terraform or AWS CLI commands, with copy buttons and downloads. Run it with credentials for the account you are connecting. It deploys per region, and deploying again updates it.
6. **Connect the account.** Opsvorn tests the role and each permission before saving. When nothing is polled, this step is **Name the account** instead.
7. **Check that data arrives.** Live checks for metrics, logs, change events, the alarm subscription and the read-only role. Each check shows:
   - when data from that AWS account first arrived;
   - for alarms, whether SNS confirmed the subscription;
   - for the role, the account's status.

The other tabs of the AWS page show what arrives:

| Tab | Contents |
| --- | --- |
| **Overview** | Data received per signal and account, and recent change events and alarms. |
| **Metrics** | Each namespace with data: its metrics, series and a sample chart. |
| **Lambda** | Invocations, errors, p95 duration, cold starts and estimated cost per function. |
| **Accounts** | Each account: status, last poll, last data and errors. Actions: test, poll now, edit and delete. |
| **Set up** | The wizard. |

### Without the UI: CloudFormation, Terraform or the AWS CLI

The templates are in [`deploy/aws`](../../deploy/aws/README.md). Opsvorn also serves the same files without a session, so any shell can download them:

```sh
curl -fsSLO https://opsvorn.example.com/api/v1/aws/cloudformation.yaml
curl -fsSLO https://opsvorn.example.com/api/v1/aws/setup.sh
curl -fsSLO https://opsvorn.example.com/api/v1/aws/terraform/main.tf   # also variables.tf, outputs.tf, versions.tf
```

The [deploy README](../../deploy/aws/README.md) covers the rest:

- [what the stack creates](../../deploy/aws/README.md#what-it-creates);
- [every setting](../../deploy/aws/README.md#settings), with its CloudFormation parameter, Terraform variable and CLI environment variable;
- [examples](../../deploy/aws/README.md#examples);
- [how to remove it](../../deploy/aws/README.md#removing-it).

In short:

- **Regions.** Deploy once per region: metric streams, log subscriptions and EventBridge rules are regional. The polling role is global, so create it in one region only (`CreatePollingRole`).
- **The ingest key** is a `NoEcho` parameter, or a sensitive variable in Terraform. Data Firehose sends it as `X-Amz-Firehose-Access-Key`. The EventBridge connection sends it as `X-Opsvorn-Key`.
- **Both Firehose streams:**
  - buffer for 60 seconds or 4 MB;
  - gzip the request body;
  - retry for 5 minutes;
  - keep records that can't be delivered for 30 days, in a private, encrypted S3 bucket (output `FailedDataBucketName`, or `failed_data_bucket` in Terraform).
- **EventBridge.** The API destination is limited to 20 requests per second. Each rule target retries for up to an hour, 20 attempts at most.

### Polling accounts

Polling does three things through the read-only role:

- reads CloudWatch metrics that no stream delivers;
- lists running EC2 instances as hosts;
- loads resource tags.

Each AWS account that Opsvorn polls is a cloud account. Manage it on the **Accounts** tab, or with `POST /api/v1/cloud/accounts` and `provider: "aws"`. An account authenticates in one of four ways:

| Mode | What Opsvorn uses | When to use it |
| --- | --- | --- |
| **IAM role** (recommended) | Opsvorn's own credentials call `sts:AssumeRole` on the account's read-only role, with the account's external ID. | Opsvorn runs in AWS, or has an IAM user of its own. |
| **Access key** | An access key ID and secret, plus an optional session token. They are stored encrypted with the instance secret. | Opsvorn runs outside AWS. Use a dedicated IAM user with only the read-only policy. |
| **Server credentials** | The Opsvorn server's default credential chain (below), optionally with a profile. | Opsvorn runs in the account it monitors. |
| **Push only** | Nothing: the account is not polled. | You only want streams, logs, events and alarms. The account still shows what it pushed. |

Opsvorn finds its own credentials with the standard AWS chain, in this order:

1. `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`.
2. The shared files `~/.aws/credentials` and `~/.aws/config`, or the ones `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE` and `AWS_PROFILE` point to. Profiles with `role_arn` and `source_profile` are assumed.
3. Web identity, as with EKS IRSA: `AWS_WEB_IDENTITY_TOKEN_FILE` and `AWS_ROLE_ARN`.
4. Container credentials, as with ECS task roles and EKS Pod Identity: `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, or `AWS_CONTAINER_CREDENTIALS_FULL_URI` with `AWS_CONTAINER_AUTHORIZATION_TOKEN` or `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`.
5. EC2 instance metadata, with IMDSv2 only. `AWS_EC2_METADATA_DISABLED=true` turns it off, and `AWS_EC2_METADATA_SERVICE_ENDPOINT` changes the address.

Temporary credentials are refreshed five minutes before they expire. Set `OPSVORN_AWS_PRINCIPAL_ARN` to the ARN of the role or user Opsvorn runs as, so that the wizard and the role-setup API write it into the role's trust policy.

An account's `config`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `regions` | `["us-east-1"]` | Regions to poll. |
| `roleArn`, `roleExternalId` | none | The role to assume. The external ID defaults to the one Opsvorn derives for the account. |
| `profile` | none | A profile in the server's shared AWS files (server credentials). |
| `polling` | `true` | `false` makes the account push only. |
| `pollMetrics` | `true` | Poll CloudWatch metrics. |
| `collectResources` | `true` | List EC2 instances as hosts and load resource tags. |
| `namespaces` | `AWS/EC2`, `AWS/EBS`, `AWS/ApplicationELB`, `AWS/RDS`, `AWS/Lambda`, `AWS/SQS`, `AWS/DynamoDB` | Namespaces to poll. An empty list polls every namespace with data in the last 3 hours. |
| `excludeNamespaces` | none | Namespaces never polled. |
| `metricFilters` | none | Metric names to poll or skip per namespace, with `*` globs, for example `{"AWS/EC2": {"exclude": ["*Credit*"]}}`. |
| `periodSeconds` | `300` | `300` or `60`. Use `60` for resources with detailed monitoring. |
| `maxMetrics` | `5000` | Metrics polled per region (at most 100,000). The rest are skipped, and the account says how many. |
| `tagFilters` | none | Up to 50 `key:value` filters, with `*` globs in values. A resource must match one filter for each key. Only metrics of matching resources are polled. |
| `endpointUrl` | none | An endpoint for every AWS call, STS included. For VPC endpoints, LocalStack or a test double. Set it under **Advanced** in the wizard's "Connect the account" step, or in the account's settings. |

A poll runs every minute on the leader instance:

1. **List.** `ListMetrics` lists the metrics. The list is cached for 15 minutes.
2. **Read.** `GetMetricData` reads each closed period once, a minute after it closes, with SampleCount, Sum, Minimum and Maximum. Each call carries up to 500 queries, and three calls run in parallel at most. When no new period has closed, no call is made.
3. **Re-read.** Each read also covers the last 10 minutes, or two periods if that is longer. When late data makes a datapoint grow, only the growth is stored, so nothing is counted twice.
4. **Hosts.** Running EC2 instances are listed every minute, so their hosts stay up.
5. **Tags.** Resource tags are reloaded every 15 minutes.

Throttled and unavailable calls are retried with backoff. A skewed server clock is corrected from AWS's `Date` header.

Problems become account statuses that say what to do, for example:

- "AccessDenied for `cloudwatch:GetMetricData`", with the fix of adding it to the role's policy;
- expired or unknown credentials;
- a role Opsvorn can't assume;
- throttling;
- a region whose calls fail.

#### Streams and polling together

When a metric stream and polling cover the same namespace, the stream wins. Within an account and region, the poller skips any namespace a stream delivered in the last 15 minutes, and the poll summary lists it under **streamed**. Both paths write the same metric names and tags, so a series continues when you switch from polling to a stream.

### CloudWatch alarms

Alarms page the on-call of an Opsvorn service through that service's **CloudWatch integration**, an integration key of type `cloudwatch`. Its URL is:

```text
https://opsvorn.example.com/api/v1/integrations/<token>/cloudwatch
```

There are two ways to deliver alarms to it:

- **SNS** (what the stack creates): an SNS topic with an HTTPS subscription to the URL.
  - Add the topic, the stack's `AlarmTopicArn` output, to your alarms' `ALARM` and `OK` actions.
  - Opsvorn checks the signature of the subscription confirmation and confirms the subscription itself. The confirmation is written to the audit log.
- **EventBridge**: a rule for `CloudWatch Alarm State Change` events, with an API destination that posts to the same URL. No SNS is involved, and the token in the URL authenticates the request.

These query parameters on the URL change the behavior:

| Parameter | Effect |
| --- | --- |
| `severity=critical\|high\|warning\|info` | A fixed severity. Without it, the severity comes from the alarm (below). |
| `insufficient_data=ignore\|trigger\|resolve` | What `INSUFFICIENT_DATA` does. The default is `ignore`. |
| `aws_account=111122223333,…` | Accept SNS messages only from topics in these accounts. Others get 403. |

An alarm maps to an alert as follows:

- `ALARM` triggers the alert and `OK` resolves it. The dedup key is `cloudwatch:<alarm ARN>`.
- The summary is `ALARM: "<name>" in <region>: <reason>`.
- The details include:
  - the condition: statistic, metric, comparison, threshold and evaluation periods;
  - the dimensions;
  - the Opsvorn metric name, such as `aws.ec2.cpuutilization`;
  - metric math queries and composite alarm rules;
  - links to the console and the SNS topic.
- The severity comes from the alarm's name or description, in this order:
  - a bracketed tag such as `[P1]`, `(warning)` or `[high]`;
  - a word in the name, as in `p2-api-latency`, `db-cpu-critical` or `SEV-2 queue depth`;
  - `severity: high` or `priority=P3` in the description;
  - otherwise `critical`.

  P1, SEV0 and SEV1 map to critical, P2 to high, P3 to warning, and P4 and P5 to info. Words such as "high-cpu" and "low-disk" in a name are not read as severities.

Alarm state changes forwarded to `/aws/events` by the change-event rule become change events of kind `alert`. They don't page: paging goes through the integration URL.

### Change events

The stack's EventBridge rule forwards these events to `POST /aws/events`:

- ECS service deployments;
- CodeDeploy deployments and CodePipeline runs;
- EC2 instance state changes, Spot interruption warnings, and Auto Scaling launches and terminations;
- AWS Health events;
- RDS instance and cluster events;
- Elastic Beanstalk and Amplify events;
- alarm state changes.

With **CloudTrail write calls** on, a second rule also forwards `AWS API Call via CloudTrail` events for management writes (`readOnly: false`). It leaves out frequent plumbing calls such as `AssumeRole` and `CreateLogStream`. EventBridge only receives these events when a trail is logging in that account and region.

To forward other events, such as ECS task state changes or GuardDuty findings, add a rule of your own whose target is the stack's API destination, with the stack's events role (outputs `EventsApiDestinationArn` and `EventsRoleArn`, or `events_api_destination_arn` and `events_role_arn` in Terraform). [EventBridge events](#eventbridge-events) lists how Opsvorn maps each kind.

EventBridge API destinations aren't available in every region. The region data of `cfn-lint` 1.63 lacks them in ap-east-2, ap-southeast-5, ap-southeast-6, ca-west-1, il-central-1, mx-central-1 and both GovCloud regions; there, turn change events off. Everything else in the stack is listed in every region.

Change events appear on the event timeline and as chart overlays (see [Change events](../telemetry/events.md)). A CloudTrail trail delivered to CloudWatch Logs produces the same change events through the log subscription.

### ECS, EKS and Lambda

**Data sources → Get started** has a guide for each of these, with the configuration filled in for your Opsvorn:

| Guide | What it sets up |
| --- | --- |
| **Amazon ECS and Fargate** | A FireLens log router (AWS for Fluent Bit) that ships container logs to Opsvorn's Datadog-compatible logs endpoint, tagged with cluster, task and container. An OpenTelemetry Collector sidecar that forwards OTLP from the app and adds task and container metrics. |
| **Amazon EKS** | The OpenTelemetry Collector Helm chart, installed twice. A DaemonSet agent collects pod logs, kubelet and host metrics, and OTLP from your pods. A one-replica Deployment collects cluster metrics and Kubernetes events. |
| **AWS Lambda** | Logs and enhanced metrics through the Firehose log subscription, with no code change. Traces through the AWS Distro for OpenTelemetry (ADOT) layer. The guide's own check follows the ADOT layer's OTLP data; the function itself shows up on the AWS page's **Lambda** tab after its next invocation, once Firehose delivers (it buffers up to 60 seconds). |

How far each guide was checked:

- **ECS.** The FireLens configuration that ECS generates from the task definition ran in Fluent Bit 5.2.1. The sidecar configuration ran in otelcol-contrib 0.167.0 against a local imitation of the ECS task metadata endpoint v4. Both sent data to a running Opsvorn.
- **EKS.** The Helm values were rendered with the opentelemetry-collector chart. The rendered agent configuration ran in otelcol-contrib 0.167.0 outside Kubernetes, without the Kubernetes receivers.
- **Lambda.** Tests cover the log and `REPORT` parsing. The ADOT layer itself was not run; it is expected to work because it exports standard OTLP/HTTP.

None of the guides were run in a real ECS task, EKS cluster or Lambda function.

## What it costs in AWS

The wizard estimates the monthly AWS charges that sending to Opsvorn adds, at us-east-1 list prices:

| Item | Price used | How it is counted |
| --- | --- | --- |
| CloudWatch metric streams | $0.003 per 1,000 metric updates | One update per metric per minute, or 43,200 a month. Each added statistic, such as p99, is one more update. |
| Data Firehose, metrics | $0.029 per GB | About 350 bytes per update in OpenTelemetry 1.0 and 600 in JSON. |
| CloudWatch `GetMetricData`, when polling | $0.01 per 1,000 metrics requested | Metrics × 4 statistics × reads per month. A 5-minute period means 8,640 reads a month, and a 1-minute period 43,200. |
| Data Firehose, logs | $0.029 per GB | The volume of logs forwarded. |

Some charges are outside the estimate:

- **CloudWatch Logs ingestion** ($0.50 per GB) is billed when logs reach CloudWatch, whether or not they are forwarded.
- **`ListMetrics`** is billed like other CloudWatch API requests, at $0.01 per 1,000 requests after the free tier. The poller calls it about four times an hour per namespace and region, so the charge is negligible.
- **`DescribeInstances` and `GetResources`** are free.
- **Lambda.** The **estimated cost** metric uses $0.0000166667 per GB-second (x86_64) and $0.20 per million requests.

Two rules of thumb follow from these prices:

- **Streams cost less than polling at 1-minute resolution.** A metric streamed every minute costs about $0.13 a month. Polling the same metric every minute costs about $1.73 a month, and polling it every 5 minutes about $0.35 at a fifth of the resolution.
- **Percentiles multiply the stream's cost.** Each added statistic is billed as one more update.

The bytes per update are an assumption, so the Firehose lines are approximate. The synthetic records in the [throughput](#throughput) benchmark were about 466 bytes per datapoint in OpenTelemetry 1.0 and 285 in JSON, before gzip.

## Reference

### Endpoints

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `POST /aws/firehose` | The ingest key as `X-Amz-Firehose-Access-Key`. The other intake key forms (`Authorization: Bearer`, `X-Opsvorn-Key`, `DD-API-KEY`) also work. | The Data Firehose HTTP endpoint destination: metric streams, CloudWatch Logs, CloudTrail, EventBridge and text records. |
| `POST /aws/events` | The ingest key as `X-Opsvorn-Key` (the EventBridge connection's API key header) or Bearer | EventBridge API destinations. The body is one event, an array, `{"events": […]}`, a CloudTrail record or `{"Records": […]}`. The answer is 202 with `{accepted, changes, invalid, errors}`, or 400 when nothing was valid. |
| `POST /api/v1/integrations/:token/cloudwatch` | The integration token in the URL, plus the SNS signature for SNS | CloudWatch alarms from SNS or EventBridge. At most 600 requests a minute per token; an unknown token gets 404. |
| `GET /api/v1/aws/setup` | viewer | What the wizard needs: the Firehose and events URLs, Opsvorn's principal ARN, and the template files. |
| `GET /api/v1/aws/cloudformation.yaml`, `/aws/setup.sh`, `/aws/terraform/:file` | none | The files in `deploy/aws`. They contain no secrets. |
| `GET /api/v1/aws/accounts/:id/role-setup` | admin | An account's external ID, trust policy and permissions policy. |
| `GET /api/v1/aws/activity` | viewer | What each AWS account pushed, by signal; the last Firehose request and error; SNS subscriptions; and the last polls. |
| `GET /api/v1/aws/namespaces?from=&to=` | viewer | Namespaces with data: metric and series counts and a sample query for each. |
| `GET /api/v1/aws/lambda?from=&to=` | viewer | Per-function invocations, errors, duration, cold starts and estimated cost. |

`from` and `to` are epoch milliseconds. They default to the last hour, and a range can span 31 days at most.

The intake routes live at the root of `OPSVORN_BASE_URL`, like the other intake endpoints (see [Telemetry intake](../telemetry/ingest.md)). Their usage is recorded under source `aws`. Accounts use the generic cloud accounts API, `/api/v1/cloud/accounts`.

### Firehose deliveries

`POST /aws/firehose` implements the [Firehose HTTP endpoint delivery contract](https://docs.aws.amazon.com/firehose/latest/dev/httpdeliveryrequestresponse.html):

- **Request.** `{"requestId", "timestamp", "records": [{"data": "<base64>"}]}`, optionally gzip-compressed with `Content-Encoding: gzip`.
- **Success.** 200 with `{"requestId", "timestamp"}`.
- **Error.** `{"requestId", "timestamp", "errorMessage"}`, with the request ID from `X-Amz-Firehose-Request-Id`. Firehose retries any answer other than 200 for the stream's retry duration (5 minutes in the stack), then writes the records to the S3 backup bucket.

| Status | When |
| --- | --- |
| 200 | Delivered. Records that can't be decoded, such as invalid base64, are counted and skipped, and the delivery is still acknowledged so that Firehose doesn't retry them forever. The last such error shows in `/api/v1/aws/activity` and on the AWS page. |
| 400 | The body isn't JSON or has no `records`. |
| 401 | The key is missing, unknown or revoked. |
| 403 | The key is a personal API key whose user lacks the responder role. |
| 413 | The body exceeds `OPSVORN_AWS_FIREHOSE_MAX_BODY_MB`, as sent or decompressed. Lower the stream's buffer size. |
| 503 | A store is unavailable. Sent with `Retry-After: 30`, and Firehose retries. |

Retries are idempotent:

- A request ID that was already answered with 200 is acknowledged again without storing anything.
- When a retry follows a partial failure, the stages already stored (change events, metrics or logs) are skipped.

#### Common attributes

A stream's `CommonAttributes` reach Opsvorn in the `X-Amz-Firehose-Common-Attributes` header. They can set:

| Attribute | Effect |
| --- | --- |
| `opsvorn_type` | Forces the record type instead of detecting it. See the values below. |
| `opsvorn_service` or `service` | The service of the logs. It wins over service names found in the records. |
| `opsvorn_env` or `env` | The environment. |
| `opsvorn_source` or `source` | The log source. |
| `opsvorn_region` or `region` | The region, when the source ARN gives none. |
| `opsvorn_account` | The 12-digit AWS account ID. |
| `opsvorn_flowlog_format` | The field list of a custom VPC flow log format (`${version} ${vpc-id} …`). |
| `opsvorn_tags` or `tags` | Extra tags, as `k:v,k2:v2`. |
| any other key | Becomes a tag. Keys must match `^[a-z][a-z0-9_.-]{0,63}$`. At most 20 such tags are kept, and values are clipped to 200 characters. |

`opsvorn_type` takes these values; aliases are in parentheses:

- `metrics` (`metric_stream`, `metric_streams`, `cloudwatch_metrics`)
- `cloudwatch_logs` (`cwlogs`)
- `cloudtrail`
- `events` (`eventbridge`); EventBridge-wrapped CloudTrail records are allowed under it
- `logs` (`text`)
- `flowlogs` (`flow_logs`, `vpc_flow_logs`)

A record of another type fails with "a record is not a X record".

The region, the account and the delivery stream's name come from the `X-Amz-Firehose-Source-Arn` header. Attributes that can't be parsed are ignored.

#### Record detection

Without `opsvorn_type`, Opsvorn detects the type of each record:

1. **Gzip.** A record that starts with the gzip magic number is decompressed. CloudWatch Logs subscriptions deliver gzip.
2. **OpenTelemetry metrics.** Varint length-delimited `ExportMetricsServiceRequest` messages are a metric stream in the OpenTelemetry 1.0 (or 0.7) format.
3. **JSON.** Otherwise, newline-delimited JSON or concatenated JSON objects are read one object at a time:
   - `metric_stream_name`, or `namespace`, `metric_name` and a `value` object: a JSON metric stream datapoint;
   - `messageType`: CloudWatch Logs subscription data (`DATA_MESSAGE`; `CONTROL_MESSAGE` is ignored);
   - `Records[]`, or an object with `eventVersion`, `eventSource` and `eventName`: CloudTrail;
   - `detail-type` and `source`: an EventBridge event;
   - anything else: a log whose JSON fields become attributes.
4. **Text.** Other text is read line by line:
   - A line in the default VPC flow log format is a flow log record. That format has 14 fields: a version, a 12-digit account, an `eni-` interface, …, `ACCEPT` or `REJECT`, and `OK`, `NODATA` or `SKIPDATA`.
   - Any other line is a log message with source `firehose` and the attribute `aws.firehose.deliveryStream`. Its service is `opsvorn_service`, or else the delivery stream's name.

### Metrics

#### Names

Names follow Datadog's AWS integration, so Datadog queries keep working:

| CloudWatch | Opsvorn | Rule |
| --- | --- | --- |
| `AWS/EC2` `CPUUtilization` | `aws.ec2.cpuutilization` | `aws.`, then the namespace without `AWS/` in lowercase, then the metric name |
| `AWS/EC2` `NetworkIn` | `aws.ec2.network_in` | CamelCase becomes snake_case |
| `AWS/SQS` `ApproximateNumberOfMessagesVisible` | `aws.sqs.approximate_number_of_messages_visible` | |
| `AWS/ApplicationELB` `HTTPCode_Target_2XX_Count` | `aws.applicationelb.httpcode_target_2xx` | `HTTPCode_…_Count` drops `_Count` |
| `AWS/ApplicationELB` `HTTPCode_ELB_502_Count` | `aws.applicationelb.httpcode_elb_5_0_2` | Specific status codes are split into digits, as in Datadog |
| `ECS/ContainerInsights` `CpuUtilized` | `aws.ecs.containerinsights.cpu_utilized` | |
| `ContainerInsights` (EKS) | `aws.containerinsights.…` | |
| `MyApp/Orders` `Latency` (custom) | `myapp.orders.latency` | Custom namespaces are lowercased and their `/` parts joined with `.` |

Units are converted from CloudWatch's:

- Seconds become `second`, and Milliseconds and Microseconds their own units.
- Bytes become `byte`, and Kilobytes through Terabytes the binary units (`kibibyte` …).
- Bits keep their units, and Percent becomes `percent`.
- Count and None have no unit.

#### Tags

Every datapoint gets these tags:

- `region` and `aws_account`;
- one tag per dimension, with the dimension name lowercased: `instanceid`, `functionname`, `queuename`, `loadbalancer`, `dbinstanceidentifier` and so on;
- for `AWS/EC2` datapoints with an `InstanceId`, the host, set to the instance ID, which links the metric to the EC2 host.

**Resource tags** are added when Opsvorn knows them. That needs a polled account with **Hosts and tags** (`collectResources`) on.

- A resource is matched through its dimension, such as an instance's ARN through `InstanceId` and a function's through `FunctionName`.
- Keys are lowercased, and characters other than letters, digits and `_.-/@` become `_`. For example, `aws:cloudformation:stack-name` becomes `aws_cloudformation_stack-name`.
- At most 20 resource tags are added. Keys that clash with `host`, `region` or `aws_account` are dropped.

#### Statistics and how to query them

Each CloudWatch datapoint (one metric, one period) is stored as **one distribution sample**, whose summary carries SampleCount, Sum, Minimum and Maximum. Metric streams and the poller both deliver these four. So one series answers every basic statistic, and the query's aggregator picks it (see [Metric queries](../telemetry/metrics.md#metric-queries)):

| CloudWatch statistic | Opsvorn query | Result per step |
| --- | --- | --- |
| Average | `avg:aws.ec2.cpuutilization{*} by {host}` | Σ Sum ÷ Σ SampleCount over the step |
| Sum | `sum:aws.lambda.invocations{*} by {functionname}` | Σ Sum |
| Minimum | `min:aws.rds.freeable_memory{*}` | The smallest Minimum |
| Maximum | `max:aws.ec2.cpuutilization{*}` | The largest Maximum |
| SampleCount | `count:aws.applicationelb.target_response_time{*}` | Σ SampleCount |
| p99, p99.9, tm99, TM(25%:75%)… | `max:aws.lambda.duration.p99{functionname:checkout}` | A gauge per added statistic (see below) |

These aggregators behave as follows:

- **The average is weighted** by sample count across resources and periods.
  - For latency metrics, `avg:aws.applicationelb.target_response_time{*}` is the mean over all requests, not an average of each load balancer's average.
  - With one sample per period, as for CPU or queue depth, the two are the same.
- **`sum:` adds every period in the step.** That is right for counters: invocations, requests, errors, bytes. For levels such as queue depth, healthy hosts or CPU, use `avg:` or `max:`. When the step is wider than the metric's period, `sum:` of a level adds up several periods.
- **Rates:** `sum:aws.applicationelb.request_count{*}.as_rate()` is requests per second.
- **Ratios:** formulas work as usual, for example `sum:aws.lambda.errors{*} by {functionname} / sum:aws.lambda.invocations{*} by {functionname} * 100`.
- **Percentile aggregators** such as `p95:` need individual observations, which CloudWatch summaries don't have.
  - `p95:aws.lambda.duration` warns that the metric "only has summaries". Use the streamed percentile gauges instead.
  - Lambda's enhanced metrics are the exception. They are built from `REPORT` lines, so `p95:aws.lambda.enhanced.duration{functionname:checkout}` is a true percentile.

**Added statistics.** Percentiles and trimmed means that a metric stream adds become gauges named `<metric>.<statistic>`, as in Datadog. The stack's `StreamPercentiles` setting adds p50, p90, p95 and p99 for these metrics:

- Lambda `Duration`;
- ALB `TargetResponseTime`;
- Classic ELB `Latency`;
- API Gateway `Latency` and `IntegrationLatency`;
- DynamoDB `SuccessfulRequestLatency`.

Each statistic becomes a gauge suffix:

| Statistic | Gauge |
| --- | --- |
| `p99` | `aws.lambda.duration.p99` |
| `p99.9` | `aws.lambda.duration.p99.9` |
| `TM99` | `….tm99` |
| `TM(25%:75%)` | `….tm_25_75` |
| `IQM` | `….iqm` |

At most 20 added statistics are kept per datapoint. The gauges carry the same tags as their metric, and the **Metrics** tab counts them with that metric.

#### Coming from Datadog

Datadog stores each statistic as a separate metric. Opsvorn stores one series and picks the statistic when you query:

| Datadog | Opsvorn |
| --- | --- |
| `avg:aws.ec2.cpuutilization{…}` (the Average) | Unchanged |
| `sum:aws.lambda.invocations{…}.as_count()` (metrics whose default statistic is Sum) | Unchanged. `.as_count()` is accepted with `sum:`. |
| `aws.<metric>.average`, such as `aws.applicationelb.target_response_time.average` | `avg:aws.<metric>` |
| `aws.<metric>.maximum` | `max:aws.<metric>` |
| `aws.<metric>.minimum` | `min:aws.<metric>` |
| `aws.<metric>.sum` | `sum:aws.<metric>` |
| `aws.<metric>.samplecount` | `count:aws.<metric>` |
| `aws.<metric>.p95`, `.p99`, `.p99.9` | Unchanged: the same gauges, when the stream adds those statistics |
| `aws.lambda.enhanced.*` | The same names and tags. The distributions also answer `p50:` to `p99.9:`. |

The tags `region`, `aws_account`, `host` (EC2) and the lowercased dimension names match Datadog's. Datadog also derives tags from resource metadata, such as `availability-zone` and `instance-type`. In Opsvorn, metrics get your resource tags (so the `Name` tag becomes `name`), and the metadata tags are on the EC2 hosts.

#### Lambda enhanced metrics

These come from each invocation's `REPORT` line (text log format) or `platform.report` event (JSON log format). They use the names of the Datadog Lambda extension:

| Metric | Type | Unit and meaning |
| --- | --- | --- |
| `aws.lambda.enhanced.invocations` | count | |
| `aws.lambda.enhanced.errors` | count | Failed invocations: error status, runtime errors, timeouts and out-of-memory kills |
| `aws.lambda.enhanced.timeouts` | count | `Task timed out` |
| `aws.lambda.enhanced.out_of_memory` | count | `Runtime.OutOfMemory`, or the runtime's out-of-memory message |
| `aws.lambda.enhanced.cold_starts` | count | Invocations with an init or SnapStart restore duration |
| `aws.lambda.enhanced.duration` | distribution | second |
| `aws.lambda.enhanced.billed_duration` | distribution | second |
| `aws.lambda.enhanced.init_duration` | distribution | second, cold starts only |
| `aws.lambda.enhanced.max_memory_used` | distribution | mebibyte |
| `aws.lambda.enhanced.memory_size` | gauge | mebibyte |
| `aws.lambda.enhanced.estimated_cost` | count | dollar |

Their tags:

- `functionname`, `memorysize`, `cold_start` (`true` or `false`), `region` and `aws_account`;
- `runtime`, taken from the `INIT_START` line;
- `executedversion`, when the version isn't `$LATEST`;
- the function's resource tags.

**Estimated cost** is billed seconds × memory in GB × $0.0000166667, plus $0.0000002 per request. These are the us-east-1 x86_64 list prices. `REPORT` lines don't name the architecture, so the cost of arm64 functions ($0.0000133334 per GB-second) is overstated by about 20%. Other regions may have other prices.

The **Lambda** tab totals these metrics per function. For functions whose logs aren't forwarded, it falls back to the CloudWatch `AWS/Lambda` metrics.

### Logs

#### CloudWatch Logs subscriptions

Each `logEvents[]` entry becomes a log:

- its `timestamp` and `message` become the log's time and message;
- the attribute `aws.awslogs` holds `{logGroup, logStream, owner}`;
- the tags `aws_account` (the owner) and `region` are added.

The source and service come from the log group's name:

| Log group | `source` | `service` and extras |
| --- | --- | --- |
| `/aws/lambda/<fn>`, and Lambda@Edge `/aws/lambda/<region>.<fn>` | `lambda` | `<fn>`, with the Lambda parsing below |
| `/aws/ecs/containerinsights/<cluster>/…` | `ecs` | `<cluster>` |
| `/ecs/<name>`, `/aws/ecs/<name>` | `ecs` | `<name>` |
| `/aws/rds/instance\|cluster\|proxy/<id>/<type>` | `rds` | `<id>`, with the tag `log_type` (`error`, `slowquery`, `postgresql`…) |
| `/aws/eks/<cluster>/cluster` | `eks` | `<cluster>` (control plane logs) |
| `/aws/containerinsights/<cluster>/application\|dataplane\|host\|performance` | `kubernetes` | `<cluster>`, with the tag `log_type` |
| `API-Gateway-Execution-Logs_<api>/<stage>` | `apigateway` | `<api>`, with the tag `stage` |
| `/aws/api-gateway/…`, `/aws/apigateway/…` | `apigateway` | The last part of the name |
| `/aws/codebuild/<project>` | `codebuild` | `<project>` |
| `/aws/vendedlogs/states/<machine>`, `/aws/states/<machine>` | `stepfunctions` | `<machine>` |
| `/aws/elasticbeanstalk/<env>/…` | `elasticbeanstalk` | `<env>` |
| `/aws/kinesisfirehose/<stream>` | `firehose` | `<stream>` |
| `/aws/appsync/apis/<id>` | `appsync` | `<id>` |
| `/aws/msk/…`, `/aws/batch/…`, `/aws/sagemaker/…`, `/aws/route53…`, `/aws/OpenSearchService/…` | `kafka`, `batch`, `sagemaker`, `route53`, `opensearch` | None |
| `aws-waf-logs-<name>` | `waf` | `<name>` |
| A name containing `flowlog`, `flow-log`, `flowlogs` or `flow-logs` (any case) | `vpc` | `vpc`, with each line parsed as a VPC flow log |
| A name containing `cloudtrail` (any case) | `cloudtrail` | `cloudtrail`, with each event parsed as a CloudTrail record |
| Anything else | `cloudwatch` | The last part of the name |

When the log group or its Lambda function has resource tags, they are added to its logs, 20 at most. Their `service` and `env` (or `environment`) tags name the logs, unless the delivery's common attributes do.

#### JSON log lines

A message that is a JSON object is parsed:

| JSON field | In Opsvorn |
| --- | --- |
| `message`, `msg` or `log` (the first that is a string) | The message |
| `level`, `severity`, `log_level`, `loglevel`, `levelname`, `status` or `severity_text` | The status. Words such as `ERROR`, `warning` and `fatal` are understood, and so are pino's numbers (10 trace to 60 fatal). |
| `service` or `service.name` | The service, unless the delivery sets it |
| `env` or `environment` | The environment, unless the delivery sets it |
| `host` or `hostname` | The host |
| `dd.trace_id` (decimal), `trace_id`, `traceId`, or `xray_trace_id` (X-Ray `1-…-…`) | The trace ID, as 32 hex characters |
| `dd.span_id` (decimal), `span_id` or `spanId` | The span ID |
| Every other field | An attribute, queried as `@field` |

Only the message field is removed, because it becomes the message. A text message gets its status from a level word in its first 80 characters, from `TRACE` to `EMERGENCY` and `ALERT`, and is `info` otherwise.

#### Lambda

Logs from `/aws/lambda/<fn>` get the service `<fn>`, the source `lambda` and these attributes:

- `lambda.request_id` and `lambda.function_name`;
- on `REPORT` lines, also `lambda.duration_ms`, `lambda.billed_duration_ms`, `lambda.max_memory_used_mb`, `lambda.memory_size_mb`, `lambda.init_duration_ms` and `lambda.cold_start`.

Both Lambda log formats are understood:

- **Text.** These lines are recognized:
  - `START`, `END` and `REPORT`, as in `REPORT RequestId: … Duration: … ms Billed Duration: … ms Memory Size: … MB Max Memory Used: … MB Init Duration: … ms`;
  - `INIT_START`, which gives the runtime version;
  - `Task timed out after …`;
  - the Node.js and Python line format, `<time>\t<request id>\t<LEVEL>\t<message>`;
  - `Invoke Error` and uncaught-exception reports, which set `error.kind`, `error.message` and `error.stack`.
- **JSON.** Application logs (`timestamp`, `level`, `requestId`, `message`) and the platform events `platform.initStart`, `platform.start`, `platform.runtimeDone`, `platform.report`, `platform.initReport` and `platform.logsDropped`.

The trace ID comes from the X-Ray tracing value in `platform.start` or `REPORT`, or from the application log's own fields. Timeouts and out-of-memory kills mark the invocation's logs as errors.

#### VPC flow logs

Each record becomes a log:

- **Message:** the raw line.
- **Source and service:** `vpc`.
- **Timestamp:** `start`.
- **Status:** `info`, or `debug` for `NODATA` and `SKIPDATA` records.
- **Tags:** `aws_account`, `region` and `vpc_id`, when the format includes them.

Its attributes:

- `aws.vpc.flowlog.<field>` for every field, with dashes turned into underscores. Numeric fields become numbers, and fields whose value is `-` are left out.
- `network.client.ip` and `network.client.port`, from `srcaddr` and `srcport`.
- `network.destination.ip` and `network.destination.port`.
- `network.protocol`: `icmp`, `tcp`, `udp`, `gre`, `esp`, `ah`, `icmpv6` or `sctp`. Other protocols keep their number.
- `network.bytes` and `network.packets`.

Detection recognizes the [default format](https://docs.aws.amazon.com/vpc/latest/userguide/flow-log-records.html) (version 2, 14 fields). For a custom format, set the common attribute `opsvorn_flowlog_format` to the flow log's `${field} …` list. A line whose field count doesn't match the format is stored as a plain log.

#### CloudTrail

Every record becomes a log:

- **Message:** `<service>:<EventName> <resources> by <user>`, plus ` failed: <errorCode> (<errorMessage>)` when the call failed.
- **Status:** `error` when there is an `errorCode`.
- **Service:** `cloudtrail`.
- **Attributes:** the record's fields.
- **Tags:** `region` and `aws_account`.

A record also becomes a **change event** when all of these hold:

- the call succeeded (no `errorCode`);
- it is a management event that changes something: not `readOnly`, and not a `Get`, `List`, `Describe` or similar call;
- it is an `AwsApiCall` or `AwsConsoleAction`;
- it isn't a frequent plumbing call such as `AssumeRole`, `PutLogEvents`, `CreateLogStream`, `CreateGrant` or `ConsoleLogin`;
- an AWS service didn't make it on your behalf.

The change event's kind is:

- **`deployment`** for these calls:
  - Lambda `UpdateFunctionCode`, `PublishVersion` and `UpdateAlias`;
  - ECS `UpdateService` with a new task definition or `forceNewDeployment`;
  - CodeDeploy `CreateDeployment`;
  - Elastic Beanstalk `UpdateEnvironment` with a version label;
  - App Runner `StartDeployment`;
  - Amplify `StartJob` and `StartDeployment`.
- **`infrastructure`** for creating, deleting, starting, stopping, scaling and similar calls.
- **`config`** for everything else.

The change event also has:

- a title such as `ec2:RunInstances i-0abc… by alice@example.com`;
- the author, from `userIdentity`, which for assumed roles is the session name;
- a link to the event in the CloudTrail console;
- the dedup key `aws:cloudtrail:<eventID>`, so a record delivered by both a trail and EventBridge is stored once.

#### EventBridge events

Every event becomes a log:

- **Source:** `eventbridge`.
- **Service:** the delivery's `opsvorn_service`, the service the event names, or the event source without `aws.`.
- **Attributes:** `aws.eventbridge`, the envelope (`id`, `detail-type`, `source`, `account`, `region`, `resources`), and `detail`.
- **Tags:** `event_source`, `region` and `aws_account`.

Some events also become change events or set the log's status:

| Event | What it becomes |
| --- | --- |
| ECS Deployment State Change | A `deployment` change event, with the service and task definition |
| CodeDeploy Deployment State-change Notification | A `deployment` change event |
| CodePipeline Pipeline Execution State Change | A `deployment` change event. Stage and action events are logs only. |
| Elastic Beanstalk deployment messages, Amplify deployments | A `deployment` change event |
| AWS Health Event | An `alert` change event, with the affected entities |
| CloudWatch Alarm State Change | An `alert` change event, also counted as an alarm. It doesn't page (see [CloudWatch alarms](#cloudwatch-alarms)). |
| EC2 Instance State-change Notification (running, stopped, terminated); Auto Scaling launch and terminate | An `infrastructure` change event |
| EC2 Spot Instance Interruption Warning | An `infrastructure` change event, with status warning |
| AWS API Call via CloudTrail | The [CloudTrail](#cloudtrail) mapping |
| ECS Task State Change | A log only. The status is `warn` when a container exited with a non-zero code. |
| RDS events | A log only. Its service is the source identifier. Failure categories are errors; failover, low storage and notification categories are warnings. |
| GuardDuty findings | A log only. Severity 7 or more is an error, 4 or more a warning. |
| Security Hub findings | A log only, with status `warn` |
| Anything else | A log only. The message comes from `detail.message`, `detail.Message` or `detail.description`. The status comes from `detail.level`, `severity` or `status`. |

### Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `OPSVORN_AWS_FIREHOSE_MAX_BODY_MB` | `64` | Largest Firehose request, as sent and after decompression (1–256). Each gzip record may decompress to 16 MB at most. |
| `OPSVORN_AWS_PRINCIPAL_ARN` | unset | The IAM role or user Opsvorn runs as, written into the polling role's trust policy. |
| `AWS_*` | unset | Opsvorn's own AWS credentials (see [Polling accounts](#polling-accounts)). `AWS_ENDPOINT_URL_STS` overrides the STS endpoint. |

## Limits

| Limit | Value |
| --- | --- |
| Firehose request | 64 MB by default (`OPSVORN_AWS_FIREHOSE_MAX_BODY_MB`). Firehose itself sends at most its buffer size, 4 MB in the stack. |
| Record after decompression | 16 MB |
| Added statistics per datapoint | 20 |
| Resource tags per metric or log | 20 (30 are kept per resource) |
| Common-attribute tags | 20, with values of up to 200 characters |
| Datapoint age | 3 hours. Older points are rejected. Firehose retries and the poller's re-reads stay well within this. |
| Polled metrics | `maxMetrics` per region (default 5,000, at most 100,000). `ListMetrics` is read for up to 200 pages, 100,000 metrics. |
| Log groups in the stack | 10 in CloudFormation and the wizard, any number in Terraform or the CLI script, or every log group with the account-level policy |
| Tag filters | 50 per account |
| SNS subscriptions listed | 100 |
| Alarm integration URL | 600 requests a minute per token |

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Firehose reports errors from the HTTP endpoint with status 401 | The stream's access key isn't a valid ingest key. Redeploy with a valid `IngestKey`. |
| Deliveries fail with 413 | Lower the stream's buffer size (`SizeInMBs`), or raise `OPSVORN_AWS_FIREHOSE_MAX_BODY_MB`. |
| Records appear in the S3 backup bucket | Opsvorn was unreachable, or answered with errors, for 5 minutes. Keys start with `metrics` or `logs`, after the stream. Fix the cause. Opsvorn has no tool to replay the backed-up records. |
| "Last Firehose error: …" on the AWS page | Opsvorn acknowledged a delivery but couldn't decode some records. The message names the record type and the problem. An `opsvorn_type` set to the wrong type gives "a record is not a X record". |
| No metrics from a namespace | For streams, check the stream's namespace filter. For polling, check the account's `namespaces` and its status. `ListMetrics` only returns metrics that had data in the last 3 hours. The poller skips a namespace that a stream delivered recently. |
| `p95:aws.…` warns that the metric "only has summaries" | CloudWatch metrics carry no observations. Use the stream's percentile gauges (`aws.<metric>.p95`), or `aws.lambda.enhanced.duration` for Lambda. |
| Totals are several times too high | `sum:` of a level (queue depth, CPU) adds every period in the step. Use `avg:` or `max:`. |
| "AccessDenied for cloudwatch:GetMetricData", or for another action | The role's policy lacks that action. The account status names it. Redeploy the stack, or add the action to the policy. |
| "Opsvorn cannot assume role …" | The role's trust policy must name Opsvorn's principal (`OPSVORN_AWS_PRINCIPAL_ARN`) and the account's external ID. The account's role setup shows both. |
| The SNS subscription stays "Pending confirmation" | Opsvorn must be reachable from SNS over https, with a certificate that SNS trusts. The AWS page's activity shows a failed confirmation and its error. Opsvorn refuses confirmation URLs other than `https://sns.<region>.amazonaws.com`. |
| An alarm doesn't page | Check three things: the alarm's `ALARM` and `OK` actions include the topic; the integration key belongs to the intended service; and `aws_account`, if set, includes the topic's account. `INSUFFICIENT_DATA` is ignored by default. |
| Lambda logs arrive, but no enhanced metrics | Only `REPORT` lines (text format) and `platform.report` events (JSON format) produce them. A subscription filter pattern that excludes them drops the metrics. |

## Throughput

These numbers come from a benchmark that posts real Firehose requests to `POST /aws/firehose` of an in-process Opsvorn. Every request is a gzip body of 100 Firehose records, which is decoded and stored in full. Each workload ran 2 warm-up and 8 measured requests; the tables show the median.

The machine was an Apple M1 Pro laptop (8 cores, 16 GB) running Node.js 20, shared with other builds (load average 20–60). PostgreSQL 15 ran on the same laptop with default settings, reached over a Unix socket. **Decode** is the parser alone, so it doesn't depend on the database; the range covers both runs. **End to end** includes the request, decoding, and storing every row.

| Workload, per request | Body (gzip) | Decode |
| --- | --- | --- |
| Metric stream, OpenTelemetry 1.0: 5,000 datapoints | 87 KiB | 69–82 ms (61,000–72,000 datapoints/s) |
| Metric stream, JSON: 5,000 datapoints | 113–114 KiB | 63–85 ms (59,000–79,000 datapoints/s) |
| CloudWatch Logs, Lambda (START, END, REPORT and app lines): 10,000 events, stored as 22,200 rows with the enhanced metrics | 131–133 KiB | 94–140 ms (72,000–107,000 events/s) |
| CloudWatch Logs, ECS JSON lines: 10,000 events | 245–247 KiB | 147–259 ms (39,000–68,000 events/s) |
| VPC flow logs (text): 10,000 flow records | 75 KiB | 51–53 ms (187,000–195,000 flow records/s) |

| Workload, per request | End to end, PostgreSQL | End to end, PGlite |
| --- | --- | --- |
| Metric stream, OpenTelemetry 1.0 | 788 ms: 6,300 datapoints/s, 127 Firehose records/s | 770 ms: 6,500 datapoints/s, 130 Firehose records/s |
| Metric stream, JSON | 632 ms: 7,900 datapoints/s, 158 Firehose records/s | 702 ms: 7,100 datapoints/s, 142 Firehose records/s |
| CloudWatch Logs, Lambda | 2.4 s: 4,200 events/s, 42 Firehose records/s | 3.4 s: 2,900 events/s, 29 Firehose records/s |
| CloudWatch Logs, ECS JSON lines | 2.4 s: 4,100 events/s, 41 Firehose records/s | 2.1 s: 4,700 events/s, 47 Firehose records/s |
| VPC flow logs | 2.4 s: 4,100 flow records/s, 41 Firehose records/s | 4.3 s: 2,300 flow records/s, 23 Firehose records/s |

What these numbers mean:

- **Storing dominates.** The parser takes 5–26 µs per datapoint, log event or flow record. End to end takes 7 to 80 times as long as decoding.
- **Metric streams.** A stream sends one update per metric per minute. With one request in flight at about 6,300 datapoints a second, one Opsvorn process is expected to keep up with a stream of roughly 380,000 metrics without percentile statistics. This was not measured against a real stream.
- **Logs** store at about 4,100–4,200 events a second per request in flight on PostgreSQL, and 2,300–4,700 on PGlite.
- These runs sent one request at a time.

PGlite is a single-threaded, in-process database meant for development and tests. Use PostgreSQL in production.

## What is verified

AWS isn't reachable from the test environment, so nothing was run against real AWS. The formats come from AWS documentation, and the tests replay documented payloads.

**Verified by automated tests** in `apps/server/test/aws-*.test.ts`:

- **Firehose:**
  - the request ID echoed on success and on errors;
  - keys in `X-Amz-Firehose-Access-Key` and as Bearer;
  - the 400, 401 and 413 answers;
  - gzip bodies and large batches;
  - 503 when a store fails, with each stage stored once across retries;
  - the source ARN and common attributes, including a forced `opsvorn_type`;
  - undecodable records acknowledged and reported.
- **Metric streams:**
  - JSON records become one summary distribution plus percentile gauges (`p99`, `p99.9`, `tm_25_75`);
  - OpenTelemetry 1.0 records, including several messages per record;
  - corrupt records are counted as invalid;
  - every CloudWatch statistic can be queried from the one stored series.
- **CloudWatch Logs:**
  - Lambda text logs, `REPORT` lines and enhanced metrics;
  - the Lambda JSON log format, failures and out-of-memory kills;
  - other log groups, VPC flow logs in the default and a custom format, and CloudTrail trails;
  - names taken from log group and function tags.
- **Change events:**
  - CloudTrail writes become change events, and every record becomes a log;
  - EventBridge ECS, CodeDeploy, CodePipeline, EC2 and Health events;
  - CloudTrail through EventBridge;
  - custom events, alarm counts and bare CloudTrail records;
  - payloads without events, or without a key, are rejected.
- **Alarms and SNS:**
  - SNS URL checks, including lookalikes such as `sns.us-east-1.amazonaws.com.evil.com`;
  - signature versions 1 and 2, with a locally generated certificate;
  - tampered, unsigned and wrongly certified messages are rejected;
  - subscription confirmation and its audit entry;
  - an alert opened by `ALARM` and resolved by `OK`, end to end on a service;
  - the `INSUFFICIENT_DATA` modes, severities and account filters;
  - EventBridge alarm events.
- **SigV4:**
  - the full [aws-c-auth signing test suite](https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite), in header and query modes;
  - unsigned payloads and path normalization.
- **Credentials:**
  - environment variables, shared files and profiles, including role profiles;
  - web identity, ECS and EKS container credentials, and IMDSv2;
  - the chain's order;
  - caching and refresh before expiry;
  - AssumeRole with an external ID and a custom STS endpoint.
- **Poller,** against a fake AWS API:
  - metrics, resource tags and EC2 hosts in several regions;
  - late data stored as growth only, and no duplicates after a store failure;
  - reading only closed periods;
  - namespaces covered by streams are skipped;
  - namespace, metric and tag filters, the metric limit and push-only accounts;
  - assuming roles and the errors when it fails;
  - `endpointUrl`;
  - a missing permission reported, then recovering;
  - per-region errors and bad credentials;
  - Test connection;
  - retries with backoff, and clock-skew correction;
  - the `ListMetrics` page limit, `GetMetricData` pagination and partial failures, and `DescribeInstances` paging.
- **Templates:**
  - the served files match `deploy/aws`;
  - the CloudFormation parameters, Terraform variables and CLI variables match what the wizard passes;
  - the same EventBridge events are forwarded by each;
  - the CLI script creates, updates and deletes resources against a fake `aws` CLI;
  - the cost estimate.
- **API:**
  - setup, and role setup (admin only);
  - activity per account;
  - the namespace summary and the Lambda table;
  - time range checks.

**Checked by hand:**

- the CloudFormation template, with `cfn-lint` 1.63: nothing in its default region, and across all regions only the missing EventBridge API destinations (see [Change events](#change-events));
- the Terraform module, with `terraform validate` and `terraform fmt -check` against AWS provider 5.58.0 (the oldest it allows) and 6.75.0, and with `terraform test` (Terraform 1.9), which plans it against a mocked AWS provider: the defaults, everything on, account-wide log subscriptions and four inputs that must be rejected;
- the ECS and EKS guides, with real Fluent Bit and OpenTelemetry Collector binaries (see [ECS, EKS and Lambda](#ecs-eks-and-lambda)).

**Expected, from AWS documentation, and not run against AWS:**

- that real Firehose, SNS, EventBridge and CloudWatch Logs deliveries match the documented formats that the tests replay;
- that the CloudFormation stack, Terraform module and CLI script deploy cleanly in a real account;
- the delay of metric streams;
- Firehose and EventBridge retries beyond what the stack configures;
- the details of Lambda@Edge and SnapStart logs, such as the restore duration;
- what Container Insights and EKS control plane logs contain.

## Known gaps

- **Lambda cost** assumes x86_64 prices, because `REPORT` lines don't name the architecture.
- **Lambda tab percentiles.** Functions whose logs aren't forwarded show no p95 duration, because CloudWatch summaries carry no percentiles unless the stream adds them.
- **Alarm alert times** are when Opsvorn received the notification. The alarm's own `StateChangeTime` is in the alert's details.
- **Failing accounts** are still polled every minute, without backoff between polls. Calls within a poll do back off.
- **Endpoint overrides.** Of the `AWS_ENDPOINT_URL_*` variables, only `AWS_ENDPOINT_URL_STS` is read. An account's `endpointUrl` covers every service.
- **GuardDuty and Security Hub.** The stack's EventBridge rule doesn't forward these findings, although `/aws/events` maps them. To get them, add them to the rule's pattern.
- **The Lambda guide** puts the ingest key in the function's environment variables in plain text. In production, use Secrets Manager or SSM parameters.
