# Opsvorn AWS integration

The AWS resources that send CloudWatch metrics, CloudWatch Logs, CloudWatch alarms and change events
to Opsvorn, and the read-only role Opsvorn assumes to poll CloudWatch and EC2. The same setup comes in
three forms; pick one:

| File | Tool |
| --- | --- |
| `opsvorn-aws.yaml` | CloudFormation (console or `aws cloudformation deploy`) |
| `terraform/` | Terraform module (Terraform ≥ 1.5, AWS provider ≥ 5.58) |
| `opsvorn-aws-setup.sh` | Bash and the AWS CLI v2 (safe to run again; `delete` removes it) |

You rarely need to edit these by hand: **Data sources → Cloud → AWS** in Opsvorn asks what to send,
then shows the exact commands with your URL, keys and external ID filled in. Opsvorn serves these
files too, so the commands work from any shell:

```sh
curl -fsSLO https://opsvorn.example.com/api/v1/aws/cloudformation.yaml   # saved as opsvorn-aws.yaml
curl -fsSLO https://opsvorn.example.com/api/v1/aws/setup.sh              # saved as opsvorn-aws-setup.sh
curl -fsSLO https://opsvorn.example.com/api/v1/aws/terraform/main.tf     # and variables.tf, outputs.tf, versions.tf
```

Deploy once per region. Metric streams, log subscriptions and EventBridge rules are regional; the
polling role is global, so create it in one region only.

## What it creates

Every part can be turned off.

- **Polling role**: a read-only IAM role with `cloudwatch:GetMetricData`,
  `cloudwatch:ListMetrics`, `ec2:DescribeInstances` and `tag:GetResources`. Only Opsvorn's server
  principal can assume it, and only with the account's external ID (both are shown by Opsvorn).
- **CloudWatch metric stream**: an Amazon Data Firehose stream that posts to
  `<opsvorn>/aws/firehose` with the ingest key. The output format is OpenTelemetry 1.0 (default) or
  JSON. It streams every namespace, only some, or all but some (at most 20), optionally with
  p50/p90/p95/p99 of latency metrics (Lambda, ALB, ELB, API Gateway, DynamoDB).
- **CloudWatch Logs**: a second Firehose stream, fed by subscription filters on up to 10 log
  groups or by an account-level subscription policy for every log group. Lambda logs become logs
  plus enhanced metrics (from REPORT lines); VPC flow logs and CloudTrail logs are parsed too.
- Both Firehose streams buffer 60 seconds or 4 MB, gzip the request body and retry for 5 minutes.
  Records Opsvorn does not accept land in an encrypted, private S3 bucket that expires them after 30
  days.
- **CloudWatch alarms**: an SNS topic subscribed to an Opsvorn service's CloudWatch integration URL
  (Opsvorn confirms the subscription). Add the topic (output `AlarmTopicArn` /
  `alarm_topic_arn`) to your alarms' actions.
- **Change events**: an EventBridge rule and API destination (`<opsvorn>/aws/events`, at most 20
  requests a second) for ECS and CodeDeploy deployments, CodePipeline runs, EC2 and Auto Scaling
  instance changes, AWS Health, RDS, Elastic Beanstalk, Amplify and alarm state changes.
  Optionally also CloudTrail management write calls (this needs a trail; frequent plumbing calls
  such as `AssumeRole` and `PutLogEvents` are left out).

## Settings

| CloudFormation | Terraform | CLI script | |
| --- | --- | --- | --- |
| stack name | `name` | `OPSVORN_PREFIX` | prefix of resource names |
| `OpsvornUrl` | `opsvorn_url` | `OPSVORN_URL` | https URL of Opsvorn, no trailing slash |
| `IngestKey` | `ingest_key` | `OPSVORN_INGEST_KEY` | ingest key (`vgi_…`) |
| `CreatePollingRole` | `create_polling_role` | (set the next two) | polling role |
| `OpsvornPrincipalArn` | `opsvorn_principal_arn` | `OPSVORN_PRINCIPAL_ARN` | role or user Opsvorn runs as |
| `ExternalId` | `external_id` | `OPSVORN_EXTERNAL_ID` | external ID of the Opsvorn account |
| `EnableMetricStream` | `enable_metric_stream` | `OPSVORN_METRIC_STREAM` | metric stream (default on) |
| `MetricStreamFormat` | `metric_stream_format` | `OPSVORN_METRIC_FORMAT` | `opentelemetry1.0` or `json` |
| `MetricNamespaceFilter`, `MetricNamespaces` | `include_namespaces` / `exclude_namespaces` | `OPSVORN_INCLUDE_NAMESPACES` / `OPSVORN_EXCLUDE_NAMESPACES` | namespaces |
| `StreamPercentiles` | `stream_percentiles` | `OPSVORN_PERCENTILES` | latency percentiles |
| `EnableLogs` | `enable_logs` | (set log groups) | CloudWatch Logs |
| `SubscribeAllLogGroups` | `subscribe_all_log_groups` | `OPSVORN_ALL_LOG_GROUPS` | every log group |
| `LogGroupNames` | `log_group_names` | `OPSVORN_LOG_GROUPS` | log groups (at most 10 in CloudFormation) |
| `LogFilterPattern` | `log_filter_pattern` | `OPSVORN_LOG_FILTER_PATTERN` | filter pattern (default: every event) |
| `EnableAlarms`, `AlarmWebhookUrl` | `enable_alarms`, `alarm_webhook_url` | `OPSVORN_ALARM_WEBHOOK_URL` | alarm topic |
| `EnableEvents` | `enable_events` | `OPSVORN_EVENTS` | change events (not in every region, see [Change events](../../docs/ingest/aws.md#change-events)) |
| `ForwardCloudTrailWrites` | `forward_cloudtrail_writes` | `OPSVORN_CLOUDTRAIL_WRITES` | CloudTrail write calls |

## Examples

CloudFormation, metrics and change events in one region, without the polling role:

```sh
aws cloudformation deploy --region us-east-1 --stack-name opsvorn \
  --template-file opsvorn-aws.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides OpsvornUrl=https://opsvorn.example.com IngestKey=vgi_... \
    CreatePollingRole=false EnableEvents=true
```

Terraform, one module block per region:

```hcl
provider "aws" {
  alias  = "eu_west_1"
  region = "eu-west-1"
}

module "opsvorn_eu_west_1" {
  source    = "./terraform"
  providers = { aws = aws.eu_west_1 }

  name       = "opsvorn"
  opsvorn_url  = "https://opsvorn.example.com"
  ingest_key = var.opsvorn_ingest_key

  create_polling_role = false
  enable_logs         = true
  log_group_names     = ["/aws/lambda/checkout"]
}
```

AWS CLI:

```sh
OPSVORN_URL=https://opsvorn.example.com OPSVORN_INGEST_KEY=vgi_... AWS_REGION=eu-west-1 \
  OPSVORN_LOG_GROUPS=/aws/lambda/checkout bash opsvorn-aws-setup.sh
```

## Removing it

- CloudFormation: delete the stack. The bucket of failed deliveries is kept; empty and delete it
  yourself.
- Terraform: `terraform destroy` stops at the bucket while it still holds failed deliveries; empty
  it first.
- CLI: `bash opsvorn-aws-setup.sh delete` (with the same `AWS_REGION` and `OPSVORN_PREFIX`) removes
  everything but the bucket.

See [docs/ingest/aws.md](../../docs/ingest/aws.md) for what each part costs in AWS, how the data is
mapped, and troubleshooting.

## Changing these files

The server embeds these files (it serves them from `/api/v1/aws/…`). After changing one, run

```sh
pnpm --filter @opsvorn/server exec tsx scripts/aws-templates.ts
```

`apps/server/test/aws-templates.test.ts` fails while the embedded copy is out of date, and checks
that the three forms take the same settings and forward the same events.
`apps/server/test/aws-cli.test.ts` runs the script against a stub AWS CLI.

To check the Terraform module without an AWS account, run `terraform init -backend=false` and then
`terraform test` in `terraform/` (Terraform 1.7 or later). The tests in `terraform/tests` plan the
module against a mocked AWS provider, with the defaults, with everything on, and with inputs that
must be rejected.
