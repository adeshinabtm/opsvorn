#!/usr/bin/env bash
# Opsvorn AWS integration with the AWS CLI: the same resources as opsvorn-aws.yaml (CloudFormation) and
# terraform/ (Terraform), created or updated in one region. Safe to run again with new settings.
#
#   OPSVORN_URL=https://opsvorn.example.com OPSVORN_INGEST_KEY=vgi_... AWS_REGION=eu-west-1 bash opsvorn-aws-setup.sh
#   ... bash opsvorn-aws-setup.sh delete      # removes everything except the S3 bucket of failed deliveries
#
# Settings (environment):
#   AWS_REGION                 region to set up (required)
#   OPSVORN_URL                  public https URL of Opsvorn, without a trailing slash
#   OPSVORN_INGEST_KEY           ingest key (vgi_...) for Data Firehose and EventBridge
#   OPSVORN_PREFIX               prefix of resource names (default opsvorn)
#   OPSVORN_PRINCIPAL_ARN        with OPSVORN_EXTERNAL_ID: create the read-only polling role (one region only)
#   OPSVORN_EXTERNAL_ID
#   OPSVORN_METRIC_STREAM        true|false: CloudWatch metric stream through Data Firehose (default true)
#   OPSVORN_METRIC_FORMAT        opentelemetry1.0|json (default opentelemetry1.0)
#   OPSVORN_INCLUDE_NAMESPACES   comma-separated namespaces to stream (default: all)
#   OPSVORN_EXCLUDE_NAMESPACES   comma-separated namespaces not to stream
#   OPSVORN_PERCENTILES          true|false: also stream p50/p90/p95/p99 of latency metrics
#   OPSVORN_LOG_GROUPS           comma-separated log groups to subscribe
#   OPSVORN_ALL_LOG_GROUPS       true|false: subscribe every log group (account-level policy)
#   OPSVORN_LOG_FILTER_PATTERN   CloudWatch Logs filter pattern (default: every event)
#   OPSVORN_ALARM_WEBHOOK_URL    CloudWatch integration URL of an Opsvorn service: SNS topic for alarms
#   OPSVORN_EVENTS               true|false: EventBridge change events (deployments, instances, Health...)
#   OPSVORN_CLOUDTRAIL_WRITES    true|false: also CloudTrail management write calls (needs a trail)
set -euo pipefail
set -f
# Functions called in $(...) do not inherit set -e, so they return 1 explicitly on failure.

ACTION=${1:-apply}
REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-}}
PREFIX=${OPSVORN_PREFIX:-opsvorn}
OPSVORN_URL=${OPSVORN_URL:-}
INGEST_KEY=${OPSVORN_INGEST_KEY:-}
PRINCIPAL_ARN=${OPSVORN_PRINCIPAL_ARN:-}
EXTERNAL_ID=${OPSVORN_EXTERNAL_ID:-}
METRIC_STREAM=${OPSVORN_METRIC_STREAM:-true}
METRIC_FORMAT=${OPSVORN_METRIC_FORMAT:-opentelemetry1.0}
INCLUDE_NAMESPACES=${OPSVORN_INCLUDE_NAMESPACES:-}
EXCLUDE_NAMESPACES=${OPSVORN_EXCLUDE_NAMESPACES:-}
PERCENTILES=${OPSVORN_PERCENTILES:-false}
LOG_GROUPS=${OPSVORN_LOG_GROUPS:-}
ALL_LOG_GROUPS=${OPSVORN_ALL_LOG_GROUPS:-false}
LOG_FILTER_PATTERN=${OPSVORN_LOG_FILTER_PATTERN:-}
ALARM_WEBHOOK_URL=${OPSVORN_ALARM_WEBHOOK_URL:-}
EVENTS=${OPSVORN_EVENTS:-false}
CLOUDTRAIL_WRITES=${OPSVORN_CLOUDTRAIL_WRITES:-false}

CHANGE_SOURCES='"aws.ecs","aws.codedeploy","aws.codepipeline","aws.health","aws.cloudwatch","aws.autoscaling","aws.ec2","aws.elasticbeanstalk","aws.amplify","aws.rds"'
CHANGE_DETAIL_TYPES='"ECS Deployment State Change","CodeDeploy Deployment State-change Notification","CodePipeline Pipeline Execution State Change","AWS Health Event","CloudWatch Alarm State Change","EC2 Instance Launch Successful","EC2 Instance Launch Unsuccessful","EC2 Instance Terminate Successful","EC2 Instance Terminate Unsuccessful","EC2 Instance State-change Notification","EC2 Spot Instance Interruption Warning","Elastic Beanstalk resource status change","Amplify Deployment Status Change","RDS DB Instance Event","RDS DB Cluster Event"'
CLOUDTRAIL_NOISY_WRITES='"AssumeRole","AssumeRoleWithSAML","AssumeRoleWithWebIdentity","ConsoleLogin","CreateGrant","CreateLogStream","CreateNetworkInterface","DeleteNetworkInterface","GetFederationToken","PutComplianceItems","PutEvaluations","PutEvents","PutInventory","PutLogEvents","PutMetricData","PutRecord","PutRecordBatch","PutRecords","PutTelemetryRecords","PutTraceSegments","RetireGrant","SendMessage","SendSSHPublicKey","StartQuery","StartSession","StopQuery","UpdateInstanceAssociationStatus","UpdateInstanceInformation"'
PERCENTILE_METRICS='{"Namespace":"AWS/Lambda","MetricName":"Duration"},{"Namespace":"AWS/ApplicationELB","MetricName":"TargetResponseTime"},{"Namespace":"AWS/ELB","MetricName":"Latency"},{"Namespace":"AWS/ApiGateway","MetricName":"Latency"},{"Namespace":"AWS/ApiGateway","MetricName":"IntegrationLatency"},{"Namespace":"AWS/DynamoDB","MetricName":"SuccessfulRequestLatency"}'

log() { printf '==> %s\n' "$*" >&2; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}
awsr() { aws --region "$REGION" "$@"; }

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "$s"
}

# "a,b" → {"Namespace":"a"},{"Namespace":"b"}
namespace_filters() {
  local IFS=, ns out=''
  for ns in $1; do
    [ -n "$ns" ] || continue
    out="$out${out:+,}{\"Namespace\":\"$(json_escape "$ns")\"}"
  done
  printf '%s' "$out"
}

is_true() { [ "$1" = true ]; }

# Runs a command; an "already exists" failure counts as success.
ignore_exists() {
  local out
  if ! out=$("$@" 2>&1); then
    case $out in
      *AlreadyExists* | *"already exists"*) return 0 ;;
      *)
        printf '%s\n' "$out" >&2
        return 1
        ;;
    esac
  fi
}

# Runs a command; a "not found" failure counts as success.
ignore_missing() {
  local out
  if ! out=$("$@" 2>&1); then
    case $out in
      *NotFound* | *NoSuchEntity* | *"does not exist"* | *NoSuchBucket*) return 0 ;;
      *)
        printf '%s\n' "$out" >&2
        return 1
        ;;
    esac
  fi
}

# New IAM roles take a few seconds before AWS services can assume them.
retry() {
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if "$@"; then return 0; fi
    [ "$attempt" = 10 ] && return 1
    log "retrying in 6s (new IAM roles take a few seconds to propagate)"
    sleep 6
  done
}

# ensure_role NAME DESCRIPTION TRUST_POLICY POLICY_NAME POLICY → prints the role ARN
ensure_role() {
  local name=$1 description=$2 trust=$3 policy_name=$4 policy=$5 arn
  if arn=$(awsr iam get-role --role-name "$name" --query Role.Arn --output text 2>/dev/null); then
    awsr iam update-assume-role-policy --role-name "$name" --policy-document "$trust" >/dev/null || return 1
  else
    arn=$(awsr iam create-role --role-name "$name" --description "$description" --assume-role-policy-document "$trust" --query Role.Arn --output text) || return 1
  fi
  awsr iam put-role-policy --role-name "$name" --policy-name "$policy_name" --policy-document "$policy" >/dev/null || return 1
  printf '%s' "$arn"
}

delete_role() {
  local name=$1 policies policy
  policies=$(awsr iam list-role-policies --role-name "$name" --query PolicyNames --output text 2>/dev/null) || return 0
  for policy in $policies; do
    [ "$policy" = None ] || awsr iam delete-role-policy --role-name "$name" --policy-name "$policy" >/dev/null
  done
  ignore_missing awsr iam delete-role --role-name "$name"
}

service_trust() { # SERVICE CONDITION_JSON
  printf '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"%s"},"Action":"sts:AssumeRole","Condition":%s}]}' "$1" "$2"
}

allow_policy() { # ACTIONS_JSON RESOURCES_JSON
  printf '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":%s,"Resource":%s}]}' "$1" "$2"
}

# ------------------------------------------------------------------ settings

[ -n "$REGION" ] || die "set AWS_REGION"
case $ACTION in apply | delete) ;; *) die "unknown action '$ACTION' (apply or delete)" ;; esac
[[ $PREFIX =~ ^[A-Za-z][A-Za-z0-9-]{0,23}$ ]] || die "OPSVORN_PREFIX must be 1-24 letters, digits or dashes, starting with a letter"

LOGS=false
if is_true "$ALL_LOG_GROUPS" || [ -n "$LOG_GROUPS" ]; then LOGS=true; fi
FIREHOSE=false
if is_true "$METRIC_STREAM" || is_true "$LOGS"; then FIREHOSE=true; fi

ACCOUNT=$(awsr sts get-caller-identity --query Account --output text)
CALLER_ARN=$(awsr sts get-caller-identity --query Arn --output text)
PARTITION=$(printf '%s' "$CALLER_ARN" | cut -d: -f2)
LOWER_PREFIX=$(printf '%s' "$PREFIX" | tr '[:upper:]' '[:lower:]')

POLLING_ROLE="$PREFIX-polling"
FIREHOSE_ROLE="$PREFIX-firehose-$REGION"
STREAM_ROLE="$PREFIX-stream-$REGION"
LOGS_ROLE="$PREFIX-logs-$REGION"
EVENTS_ROLE="$PREFIX-events-$REGION"
BUCKET="$LOWER_PREFIX-failed-$ACCOUNT-$REGION"
FIREHOSE_LOG_GROUP="/aws/kinesisfirehose/$PREFIX"
METRICS_STREAM="$PREFIX-metrics"
LOGS_STREAM="$PREFIX-logs"
METRIC_STREAM_NAME="$PREFIX-metrics"
SUBSCRIPTION="$PREFIX-logs"
TOPIC="$PREFIX-alarms"
CONNECTION="$PREFIX-events"
DESTINATION="$PREFIX-events"
CHANGES_RULE="$PREFIX-changes"
CLOUDTRAIL_RULE="$PREFIX-cloudtrail"

# ------------------------------------------------------------------ delete

if [ "$ACTION" = delete ]; then
  log "deleting the Opsvorn integration in $REGION ($ACCOUNT)"
  for rule in "$CHANGES_RULE" "$CLOUDTRAIL_RULE"; do
    ignore_missing awsr events remove-targets --rule "$rule" --ids opsvorn
    ignore_missing awsr events delete-rule --name "$rule"
  done
  ignore_missing awsr events delete-api-destination --name "$DESTINATION"
  ignore_missing awsr events delete-connection --name "$CONNECTION"
  delete_role "$EVENTS_ROLE"
  ignore_missing awsr sns delete-topic --topic-arn "arn:$PARTITION:sns:$REGION:$ACCOUNT:$TOPIC"
  ignore_missing awsr logs delete-account-policy --policy-name "$SUBSCRIPTION" --policy-type SUBSCRIPTION_FILTER_POLICY
  IFS=, read -ra groups <<<"$LOG_GROUPS"
  for group in ${groups[@]+"${groups[@]}"}; do
    ignore_missing awsr logs delete-subscription-filter --log-group-name "$group" --filter-name "$SUBSCRIPTION"
  done
  delete_role "$LOGS_ROLE"
  ignore_missing awsr cloudwatch delete-metric-stream --name "$METRIC_STREAM_NAME"
  delete_role "$STREAM_ROLE"
  ignore_missing awsr firehose delete-delivery-stream --delivery-stream-name "$METRICS_STREAM"
  ignore_missing awsr firehose delete-delivery-stream --delivery-stream-name "$LOGS_STREAM"
  delete_role "$FIREHOSE_ROLE"
  ignore_missing awsr logs delete-log-group --log-group-name "$FIREHOSE_LOG_GROUP"
  if [ -n "$PRINCIPAL_ARN" ]; then delete_role "$POLLING_ROLE"; fi
  log "done; the bucket s3://$BUCKET (failed deliveries, if any) is kept: empty and delete it yourself"
  exit 0
fi

# ------------------------------------------------------------------ apply: checks

if is_true "$FIREHOSE" || is_true "$EVENTS"; then
  [[ $OPSVORN_URL =~ ^https://[^[:space:]/]+(/[^[:space:]]*)?[^[:space:]/]$ ]] || die "OPSVORN_URL must be an https URL without a trailing slash"
  [ -n "$INGEST_KEY" ] || die "set OPSVORN_INGEST_KEY"
fi
case $METRIC_FORMAT in opentelemetry1.0 | json) ;; *) die "OPSVORN_METRIC_FORMAT must be opentelemetry1.0 or json" ;; esac
if [ -n "$INCLUDE_NAMESPACES" ] && [ -n "$EXCLUDE_NAMESPACES" ]; then die "set OPSVORN_INCLUDE_NAMESPACES or OPSVORN_EXCLUDE_NAMESPACES, not both"; fi
if [ -n "$ALARM_WEBHOOK_URL" ] && ! [[ $ALARM_WEBHOOK_URL =~ ^https?://[^[:space:]]+$ ]]; then die "OPSVORN_ALARM_WEBHOOK_URL must be an http(s) URL"; fi
if [ -n "$PRINCIPAL_ARN" ] && [ -z "$EXTERNAL_ID" ]; then die "set OPSVORN_EXTERNAL_ID with OPSVORN_PRINCIPAL_ARN"; fi
case $LOG_FILTER_PATTERN in *$'\n'* | *$'\r'* | *$'\t'*) die "OPSVORN_LOG_FILTER_PATTERN must be a single line" ;; esac

log "setting up Opsvorn in $REGION ($ACCOUNT)"
SUMMARY=''
summary() { SUMMARY="$SUMMARY$(printf '  %-22s %s' "$1" "$2")"$'\n'; }

# ------------------------------------------------------------------ polling role

if [ -n "$PRINCIPAL_ARN" ]; then
  log "polling role $POLLING_ROLE"
  trust=$(printf '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":"%s"},"Action":"sts:AssumeRole","Condition":{"StringEquals":{"sts:ExternalId":"%s"}}}]}' \
    "$(json_escape "$PRINCIPAL_ARN")" "$(json_escape "$EXTERNAL_ID")")
  policy='{"Version":"2012-10-17","Statement":[{"Sid":"OpsvornReadOnly","Effect":"Allow","Action":["cloudwatch:GetMetricData","cloudwatch:ListMetrics","ec2:DescribeInstances","tag:GetResources"],"Resource":"*"}]}'
  POLLING_ROLE_ARN=$(ensure_role "$POLLING_ROLE" "Read-only role Opsvorn assumes to poll CloudWatch metrics, EC2 instances and resource tags" "$trust" opsvorn-read-only "$policy")
  summary "Polling role" "$POLLING_ROLE_ARN  (paste into Opsvorn)"
fi

# ------------------------------------------------------------------ Data Firehose → Opsvorn

# http_endpoint_json OPSVORN_TYPE KIND S3_KEY (S3Configuration to create, S3Update to update)
http_endpoint_json() {
  local type=$1 kind=$2 s3key=$3
  printf '{"EndpointConfiguration":{"Url":"%s","Name":"Opsvorn","AccessKey":"%s"},' "$(json_escape "$OPSVORN_URL/aws/firehose")" "$(json_escape "$INGEST_KEY")"
  printf '"RequestConfiguration":{"ContentEncoding":"GZIP","CommonAttributes":[{"AttributeName":"opsvorn_type","AttributeValue":"%s"}]},' "$type"
  printf '"BufferingHints":{"IntervalInSeconds":60,"SizeInMBs":4},"RetryOptions":{"DurationInSeconds":300},"RoleARN":"%s",' "$FIREHOSE_ROLE_ARN"
  printf '"CloudWatchLoggingOptions":{"Enabled":true,"LogGroupName":"%s","LogStreamName":"%s-delivery"},' "$FIREHOSE_LOG_GROUP" "$kind"
  printf '"S3BackupMode":"FailedDataOnly","%s":{"RoleARN":"%s","BucketARN":"%s","Prefix":"%s/","ErrorOutputPrefix":"%s-errors/",' "$s3key" "$FIREHOSE_ROLE_ARN" "$BUCKET_ARN" "$kind" "$kind"
  printf '"BufferingHints":{"IntervalInSeconds":300,"SizeInMBs":5},"CompressionFormat":"GZIP",'
  printf '"CloudWatchLoggingOptions":{"Enabled":true,"LogGroupName":"%s","LogStreamName":"failed-data-backup"}}}' "$FIREHOSE_LOG_GROUP"
}

# ensure_delivery_stream NAME OPSVORN_TYPE KIND → prints the stream ARN once it is ACTIVE
ensure_delivery_stream() {
  local name=$1 type=$2 kind=$3 current version destination status attempt
  if current=$(awsr firehose describe-delivery-stream --delivery-stream-name "$name" --query 'DeliveryStreamDescription.[VersionId,Destinations[0].DestinationId]' --output text 2>/dev/null); then
    read -r version destination <<<"$current"
    retry awsr firehose update-destination --delivery-stream-name "$name" --current-delivery-stream-version-id "$version" --destination-id "$destination" \
      --http-endpoint-destination-update "$(http_endpoint_json "$type" "$kind" S3Update)" >/dev/null || return 1
  else
    retry awsr firehose create-delivery-stream --delivery-stream-name "$name" --delivery-stream-type DirectPut \
      --http-endpoint-destination-configuration "$(http_endpoint_json "$type" "$kind" S3Configuration)" >/dev/null || return 1
  fi
  for attempt in $(seq 1 60); do
    status=$(awsr firehose describe-delivery-stream --delivery-stream-name "$name" --query DeliveryStreamDescription.DeliveryStreamStatus --output text) || return 1
    [ "$status" = ACTIVE ] && break
    if [ "$attempt" = 60 ]; then
      log "delivery stream $name is $status"
      return 1
    fi
    sleep 5
  done
  awsr firehose describe-delivery-stream --delivery-stream-name "$name" --query DeliveryStreamDescription.DeliveryStreamARN --output text
}

if is_true "$FIREHOSE"; then
  log "S3 bucket $BUCKET for failed deliveries"
  BUCKET_ARN="arn:$PARTITION:s3:::$BUCKET"
  if ! awsr s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
    if [ "$REGION" = us-east-1 ]; then
      awsr s3api create-bucket --bucket "$BUCKET" >/dev/null
    else
      awsr s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null
    fi
  fi
  awsr s3api put-public-access-block --bucket "$BUCKET" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  awsr s3api put-bucket-ownership-controls --bucket "$BUCKET" --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
  awsr s3api put-bucket-encryption --bucket "$BUCKET" \
    --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
  awsr s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" \
    --lifecycle-configuration '{"Rules":[{"ID":"expire-failed-deliveries","Status":"Enabled","Filter":{"Prefix":""},"Expiration":{"Days":30},"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":7}}]}'
  awsr s3api put-bucket-policy --bucket "$BUCKET" \
    --policy "$(printf '{"Version":"2012-10-17","Statement":[{"Sid":"DenyInsecureTransport","Effect":"Deny","Principal":"*","Action":"s3:*","Resource":["%s","%s/*"],"Condition":{"Bool":{"aws:SecureTransport":"false"}}}]}' "$BUCKET_ARN" "$BUCKET_ARN")"

  log "log group $FIREHOSE_LOG_GROUP for delivery errors"
  ignore_exists awsr logs create-log-group --log-group-name "$FIREHOSE_LOG_GROUP"
  awsr logs put-retention-policy --log-group-name "$FIREHOSE_LOG_GROUP" --retention-in-days 14
  for stream in metrics-delivery logs-delivery failed-data-backup; do
    ignore_exists awsr logs create-log-stream --log-group-name "$FIREHOSE_LOG_GROUP" --log-stream-name "$stream"
  done

  log "role $FIREHOSE_ROLE"
  FIREHOSE_ROLE_ARN=$(ensure_role "$FIREHOSE_ROLE" "Lets Data Firehose back up failed deliveries to S3 and log delivery errors" \
    "$(service_trust firehose.amazonaws.com "{\"StringEquals\":{\"sts:ExternalId\":\"$ACCOUNT\"}}")" opsvorn-firehose \
    "$(printf '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:AbortMultipartUpload","s3:GetBucketLocation","s3:GetObject","s3:ListBucket","s3:ListBucketMultipartUploads","s3:PutObject"],"Resource":["%s","%s/*"]},{"Effect":"Allow","Action":"logs:PutLogEvents","Resource":"arn:%s:logs:%s:%s:log-group:%s:*"}]}' \
      "$BUCKET_ARN" "$BUCKET_ARN" "$PARTITION" "$REGION" "$ACCOUNT" "$FIREHOSE_LOG_GROUP")")
fi

# ------------------------------------------------------------------ CloudWatch metric stream

if is_true "$METRIC_STREAM"; then
  log "delivery stream $METRICS_STREAM"
  METRICS_STREAM_ARN=$(ensure_delivery_stream "$METRICS_STREAM" metrics metrics)
  log "metric stream $METRIC_STREAM_NAME"
  STREAM_ROLE_ARN=$(ensure_role "$STREAM_ROLE" "Lets the CloudWatch metric stream write to the Opsvorn delivery stream" \
    "$(service_trust streams.metrics.cloudwatch.amazonaws.com "{\"StringEquals\":{\"aws:SourceAccount\":\"$ACCOUNT\"}}")" opsvorn-metric-stream \
    "$(allow_policy '["firehose:PutRecord","firehose:PutRecordBatch"]' "\"$METRICS_STREAM_ARN\"")")
  stream_args=(--name "$METRIC_STREAM_NAME" --firehose-arn "$METRICS_STREAM_ARN" --role-arn "$STREAM_ROLE_ARN" --output-format "$METRIC_FORMAT")
  if [ -n "$INCLUDE_NAMESPACES" ]; then stream_args+=(--include-filters "[$(namespace_filters "$INCLUDE_NAMESPACES")]"); fi
  if [ -n "$EXCLUDE_NAMESPACES" ]; then stream_args+=(--exclude-filters "[$(namespace_filters "$EXCLUDE_NAMESPACES")]"); fi
  if is_true "$PERCENTILES"; then
    stream_args+=(--statistics-configurations "[{\"IncludeMetrics\":[$PERCENTILE_METRICS],\"AdditionalStatistics\":[\"p50\",\"p90\",\"p95\",\"p99\"]}]")
  fi
  retry awsr cloudwatch put-metric-stream "${stream_args[@]}" >/dev/null
  summary "Metric stream" "$METRIC_STREAM_NAME ($METRIC_FORMAT)"
fi

# ------------------------------------------------------------------ CloudWatch Logs subscriptions

if is_true "$LOGS"; then
  log "delivery stream $LOGS_STREAM"
  LOGS_STREAM_ARN=$(ensure_delivery_stream "$LOGS_STREAM" cloudwatch_logs logs)
  log "role $LOGS_ROLE"
  LOGS_ROLE_ARN=$(ensure_role "$LOGS_ROLE" "Lets CloudWatch Logs subscription filters write to the Opsvorn delivery stream" \
    "$(service_trust logs.amazonaws.com "{\"StringLike\":{\"aws:SourceArn\":\"arn:$PARTITION:logs:$REGION:$ACCOUNT:*\"}}")" opsvorn-logs-subscription \
    "$(allow_policy '["firehose:PutRecord","firehose:PutRecordBatch"]' "\"$LOGS_STREAM_ARN\"")")
  if is_true "$ALL_LOG_GROUPS"; then
    log "account subscription policy $SUBSCRIPTION (every log group)"
    retry awsr logs put-account-policy --policy-name "$SUBSCRIPTION" --policy-type SUBSCRIPTION_FILTER_POLICY --scope ALL \
      --selection-criteria "LogGroupName NOT IN [\"$FIREHOSE_LOG_GROUP\"]" \
      --policy-document "$(printf '{"DestinationArn":"%s","RoleArn":"%s","FilterPattern":"%s"}' "$LOGS_STREAM_ARN" "$LOGS_ROLE_ARN" "$(json_escape "$LOG_FILTER_PATTERN")")" >/dev/null
    summary "Logs" "every log group (account policy $SUBSCRIPTION)"
  else
    IFS=, read -ra groups <<<"$LOG_GROUPS"
    for group in "${groups[@]}"; do
      [ -n "$group" ] || continue
      log "subscription filter on $group"
      retry awsr logs put-subscription-filter --log-group-name "$group" --filter-name "$SUBSCRIPTION" --filter-pattern "$LOG_FILTER_PATTERN" \
        --destination-arn "$LOGS_STREAM_ARN" --role-arn "$LOGS_ROLE_ARN"
    done
    summary "Logs" "$LOG_GROUPS"
  fi
fi

# ------------------------------------------------------------------ CloudWatch alarms → SNS → Opsvorn

if [ -n "$ALARM_WEBHOOK_URL" ]; then
  log "SNS topic $TOPIC for CloudWatch alarms"
  TOPIC_ARN=$(awsr sns create-topic --name "$TOPIC" --attributes '{"DisplayName":"Opsvorn alarms"}' --query TopicArn --output text)
  delivery_policy='{"healthyRetryPolicy":{"numRetries":20,"numNoDelayRetries":0,"minDelayTarget":5,"maxDelayTarget":60,"numMinDelayRetries":3,"numMaxDelayRetries":10,"backoffFunction":"exponential"},"throttlePolicy":{"maxReceivesPerSecond":10}}'
  awsr sns subscribe --topic-arn "$TOPIC_ARN" --protocol "${ALARM_WEBHOOK_URL%%:*}" --notification-endpoint "$ALARM_WEBHOOK_URL" \
    --attributes "{\"DeliveryPolicy\":\"$(json_escape "$delivery_policy")\"}" --return-subscription-arn >/dev/null
  summary "Alarm topic" "$TOPIC_ARN  (add to the ALARM and OK actions of alarms that should page)"
fi

# ------------------------------------------------------------------ EventBridge → Opsvorn

if is_true "$EVENTS"; then
  log "EventBridge connection $CONNECTION and API destination $DESTINATION"
  auth="{\"ApiKeyAuthParameters\":{\"ApiKeyName\":\"X-Opsvorn-Key\",\"ApiKeyValue\":\"$(json_escape "$INGEST_KEY")\"}}"
  if awsr events describe-connection --name "$CONNECTION" >/dev/null 2>&1; then
    CONNECTION_ARN=$(awsr events update-connection --name "$CONNECTION" --authorization-type API_KEY --auth-parameters "$auth" --query ConnectionArn --output text)
  else
    CONNECTION_ARN=$(awsr events create-connection --name "$CONNECTION" --description 'Opsvorn ingest key' --authorization-type API_KEY --auth-parameters "$auth" --query ConnectionArn --output text)
  fi
  for attempt in $(seq 1 30); do
    state=$(awsr events describe-connection --name "$CONNECTION" --query ConnectionState --output text)
    [ "$state" = AUTHORIZED ] && break
    [ "$attempt" = 30 ] && die "connection $CONNECTION is $state"
    sleep 2
  done
  destination_args=(--name "$DESTINATION" --connection-arn "$CONNECTION_ARN" --invocation-endpoint "$OPSVORN_URL/aws/events" --http-method POST --invocation-rate-limit-per-second 20)
  if awsr events describe-api-destination --name "$DESTINATION" >/dev/null 2>&1; then
    DESTINATION_ARN=$(awsr events update-api-destination "${destination_args[@]}" --query ApiDestinationArn --output text)
  else
    DESTINATION_ARN=$(awsr events create-api-destination "${destination_args[@]}" --description 'Opsvorn change events' --query ApiDestinationArn --output text)
  fi
  log "role $EVENTS_ROLE"
  EVENTS_ROLE_ARN=$(ensure_role "$EVENTS_ROLE" "Lets EventBridge rules invoke the Opsvorn API destination" \
    "$(service_trust events.amazonaws.com "{\"StringEquals\":{\"aws:SourceAccount\":\"$ACCOUNT\"}}")" opsvorn-api-destination \
    "$(allow_policy '"events:InvokeApiDestination"' "\"$DESTINATION_ARN\"")")
  targets="[{\"Id\":\"opsvorn\",\"Arn\":\"$DESTINATION_ARN\",\"RoleArn\":\"$EVENTS_ROLE_ARN\",\"RetryPolicy\":{\"MaximumEventAgeInSeconds\":3600,\"MaximumRetryAttempts\":20}}]"

  log "rule $CHANGES_RULE"
  awsr events put-rule --name "$CHANGES_RULE" --state ENABLED \
    --description 'Deployments, instance and Auto Scaling changes, AWS Health and alarm state changes for Opsvorn' \
    --event-pattern "{\"source\":[$CHANGE_SOURCES],\"detail-type\":[$CHANGE_DETAIL_TYPES]}" >/dev/null
  failed=$(retry awsr events put-targets --rule "$CHANGES_RULE" --targets "$targets" --query FailedEntryCount --output text)
  [ "$failed" = 0 ] || die "could not add the Opsvorn target to $CHANGES_RULE"

  if is_true "$CLOUDTRAIL_WRITES"; then
    log "rule $CLOUDTRAIL_RULE"
    awsr events put-rule --name "$CLOUDTRAIL_RULE" --state ENABLED \
      --description 'CloudTrail management write calls for Opsvorn (without plumbing calls)' \
      --event-pattern "{\"detail-type\":[\"AWS API Call via CloudTrail\"],\"detail\":{\"readOnly\":[false],\"eventName\":[{\"anything-but\":[$CLOUDTRAIL_NOISY_WRITES]}]}}" >/dev/null
    failed=$(retry awsr events put-targets --rule "$CLOUDTRAIL_RULE" --targets "$targets" --query FailedEntryCount --output text)
    [ "$failed" = 0 ] || die "could not add the Opsvorn target to $CLOUDTRAIL_RULE"
  else
    ignore_missing awsr events remove-targets --rule "$CLOUDTRAIL_RULE" --ids opsvorn
    ignore_missing awsr events delete-rule --name "$CLOUDTRAIL_RULE"
  fi
  summary "Change events" "$DESTINATION_ARN"
fi

printf 'Opsvorn is set up in %s (%s).\n%s' "$REGION" "$ACCOUNT" "$SUMMARY"
