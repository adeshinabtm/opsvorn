// Every built-in pack. One file per technology, grouped by category; add new packs here.
import type { PackDefInput } from '../model';
import awsCloudfront from './aws/cloudfront';
import awsDynamodb from './aws/dynamodb';
import awsEc2 from './aws/ec2';
import awsEcs from './aws/ecs';
import awsEks from './aws/eks';
import awsElb from './aws/elb';
import awsLambda from './aws/lambda';
import awsRds from './aws/rds';
import awsS3 from './aws/s3';
import awsSns from './aws/sns';
import awsSqs from './aws/sqs';
import azureAks from './azure/aks';
import azureAppservice from './azure/appservice';
import azureServicebus from './azure/servicebus';
import azureSql from './azure/sql';
import azureVm from './azure/vm';
import discord from './collaboration/discord';
import emailTile from './collaboration/email';
import googleChat from './collaboration/google-chat';
import gotify from './collaboration/gotify';
import mattermost from './collaboration/mattermost';
import ntfy from './collaboration/ntfy';
import opsgenie from './collaboration/opsgenie';
import pagerduty from './collaboration/pagerduty';
import pushover from './collaboration/pushover';
import slack from './collaboration/slack';
import smsTile from './collaboration/sms';
import teams from './collaboration/teams';
import telegram from './collaboration/telegram';
import voiceTile from './collaboration/voice';
import webhookTile from './collaboration/webhook';
import consul from './containers/consul';
import containerd from './containers/containerd';
import docker from './containers/docker';
import etcd from './containers/etcd';
import istio from './containers/istio';
import kubernetes from './containers/kubernetes';
import linkerd from './containers/linkerd';
import cassandra from './databases/cassandra';
import clickhouse from './databases/clickhouse';
import cockroachdb from './databases/cockroachdb';
import elasticsearch from './databases/elasticsearch';
import memcached from './databases/memcached';
import mongodb from './databases/mongodb';
import mysql from './databases/mysql';
import postgresql from './databases/postgresql';
import redis from './databases/redis';
import sqlserver from './databases/sqlserver';
import argocd from './devtools/argocd';
import github from './devtools/github';
import gitlab from './devtools/gitlab';
import jenkins from './devtools/jenkins';
import terraform from './devtools/terraform';
import gcpCloudrun from './gcp/cloudrun';
import gcpCloudsql from './gcp/cloudsql';
import gcpCompute from './gcp/compute';
import gcpGke from './gcp/gke';
import gcpPubsub from './gcp/pubsub';
import anthropic from './llm/anthropic';
import azureOpenai from './llm/azure-openai';
import bedrock from './llm/bedrock';
import gemini from './llm/gemini';
import langchain from './llm/langchain';
import openai from './llm/openai';
import activemq from './messaging/activemq';
import kafka from './messaging/kafka';
import nats from './messaging/nats';
import rabbitmq from './messaging/rabbitmq';
import alertmanager from './observability/alertmanager';
import datadogAgent from './observability/datadog-agent';
import fluentBit from './observability/fluent-bit';
import grafana from './observability/grafana';
import jaeger from './observability/jaeger';
import loki from './observability/loki';
import opentelemetry from './observability/opentelemetry';
import prometheus from './observability/prometheus';
import statsd from './observability/statsd';
import vector from './observability/vector';
import zipkin from './observability/zipkin';
import linux from './os/linux';
import ntp from './os/ntp';
import systemd from './os/systemd';
import windows from './os/windows';
import dotnet from './runtimes/dotnet';
import go from './runtimes/go';
import jvm from './runtimes/jvm';
import nodejs from './runtimes/nodejs';
import phpFpm from './runtimes/php-fpm';
import python from './runtimes/python';
import ruby from './runtimes/ruby';
import apache from './web/apache';
import caddy from './web/caddy';
import envoy from './web/envoy';
import haproxy from './web/haproxy';
import iis from './web/iis';
import nginx from './web/nginx';
import traefik from './web/traefik';

export const BUILTIN_PACKS: PackDefInput[] = [
  // databases
  postgresql,
  mysql,
  redis,
  memcached,
  mongodb,
  elasticsearch,
  cassandra,
  clickhouse,
  sqlserver,
  cockroachdb,
  // messaging
  kafka,
  rabbitmq,
  nats,
  activemq,
  // web
  nginx,
  apache,
  haproxy,
  envoy,
  traefik,
  caddy,
  iis,
  // containers
  kubernetes,
  docker,
  containerd,
  istio,
  linkerd,
  consul,
  etcd,
  // runtimes
  nodejs,
  jvm,
  python,
  go,
  dotnet,
  ruby,
  phpFpm,
  // os
  linux,
  windows,
  systemd,
  ntp,
  // aws
  awsEc2,
  awsRds,
  awsLambda,
  awsElb,
  awsS3,
  awsDynamodb,
  awsSqs,
  awsSns,
  awsCloudfront,
  awsEcs,
  awsEks,
  // gcp
  gcpCompute,
  gcpCloudsql,
  gcpGke,
  gcpPubsub,
  gcpCloudrun,
  // azure
  azureVm,
  azureSql,
  azureAks,
  azureAppservice,
  azureServicebus,
  // observability
  opentelemetry,
  prometheus,
  alertmanager,
  datadogAgent,
  statsd,
  fluentBit,
  vector,
  grafana,
  loki,
  jaeger,
  zipkin,
  // devtools
  github,
  gitlab,
  jenkins,
  argocd,
  terraform,
  // collaboration
  slack,
  teams,
  pagerduty,
  opsgenie,
  emailTile,
  smsTile,
  voiceTile,
  discord,
  googleChat,
  mattermost,
  telegram,
  webhookTile,
  ntfy,
  pushover,
  gotify,
  // llm
  openai,
  azureOpenai,
  anthropic,
  bedrock,
  gemini,
  langchain,
];
