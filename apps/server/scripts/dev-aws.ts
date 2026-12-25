/**
 * `scripts/dev-aws.ts` runs Opsvorn in memory for working on the AWS area:
 *
 * - a fake AWS on 127.0.0.1 (STS, CloudWatch, EC2 and the tagging API, checking SigV4) that two
 *   accounts poll through their OpsvornIntegration role: "Acme production" and "Acme sandbox", whose
 *   role expects another external ID, so it shows the error state;
 * - CloudWatch metric streams through Firehose: OpenTelemetry 1.0 from us-east-1 (EC2, ALB, RDS,
 *   SQS, DynamoDB, Lambda) and JSON from eu-west-1 (EC2, Lambda, SNS). EBS, ElastiCache and the NAT
 *   gateway are only polled;
 * - CloudWatch Logs through Firehose: three Lambda functions (Node JSON logs with Powertools, Python
 *   text logs with X-Ray, Node text logs with timeouts), an ECS service, VPC flow logs and CloudTrail;
 * - EventBridge events (ECS deployments, AWS Health, GuardDuty) and a CloudWatch alarm on the load
 *   balancer's 5XX count that SNS delivers, signed, to the "Storefront" service;
 * - an hour of history and a live loop. Every 20 minutes the orders database slows down for a few
 *   minutes: checkout-api errors and 5XXs climb, the orders queue backs up, the alarm fires and then
 *   recovers. checkout-api and the orders-api ECS service deploy every 40 minutes.
 *
 * The server's own AWS credentials are the fake's access key, so an account added in the UI works
 * too: the fake's third account, "staging" (222233334444), has an OpsvornIntegration role that trusts
 * any external ID. Give the fake's URL as the endpoint URL under Advanced. Nothing is written to
 * disk. Stop it with Ctrl+C.
 *
 *   PORT           port for the UI/API (default 4006)
 *   HOST           interface to bind (default 127.0.0.1)
 *   DEV_AWS_EMPTY  set to 1 for a fresh workspace without AWS accounts (the setup / empty state)
 *
 * The AWS estate itself is simulated by `scripts/aws-sim.ts`.
 *
 * Build the web app first (`pnpm build`), then:
 *   PORT=4006 pnpm --filter @opsvorn/server exec tsx scripts/dev-aws.ts
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { setSnsFetcher } from '../src/telemetry/aws/sns';
import { serveFakeAws } from '../test/fixtures/aws/fake-aws';
import {
  ALARM,
  type AwsStory,
  type AwsStorySeeded,
  fake,
  FIRST_INCIDENT,
  INCIDENT_EVERY,
  POLLER_KEY,
  POLLER_SECRET,
  PROD,
  ROLE,
  SANDBOX,
  seedAwsStory,
  STAGING,
  OPSVORN_ACCOUNT,
} from './aws-sim';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

// The server's own credentials (used to assume the accounts' roles) are the fake poller user's.
process.env.AWS_ACCESS_KEY_ID = POLLER_KEY;
process.env.AWS_SECRET_ACCESS_KEY = POLLER_SECRET;
delete process.env.AWS_SESSION_TOKEN;
process.env.OPSVORN_AWS_PRINCIPAL_ARN ??= `arn:aws:iam::${OPSVORN_ACCOUNT}:user/opsvorn-poller`;

const empty = ['1', 'true', 'yes'].includes((process.env.DEV_AWS_EMPTY ?? '').trim().toLowerCase());
const port = Number(process.env.PORT || 4006);
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`;

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a port number (got "${process.env.PORT}").`);
  process.exit(1);
}

const fakeServer = await serveFakeAws(fake).catch((err: unknown) => {
  console.error(`The fake AWS could not start: ${errorMessage(err)}`);
  process.exit(1);
});

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host,
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
  hostMetrics: false,
}).catch(async (err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  await fakeServer.close().catch(() => undefined);
  process.exit(1);
});
const { app, ctx } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

let seeded: AwsStorySeeded = { records: 0, logs: 0, events: 0, sandbox: '' };
let story: AwsStory | null = null;
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Admin', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  if (!empty) {
    console.log('  Seeding two AWS accounts with an hour of metrics, logs and events…');
    story = await seedAwsStory({ app, ctx, api }, { endpointUrl: fakeServer.url, sandbox: true });
    ({ seeded } = story);
  }
} catch (err) {
  console.error(`Could not seed the dev workspace: ${errorMessage(err)}`);
  setSnsFetcher(null);
  await opsvorn.close().catch(() => undefined);
  await fakeServer.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  setSnsFetcher(null);
  await opsvorn.close().catch(() => undefined);
  await fakeServer.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

story?.start();

const clock = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (AWS dev) is running at ${baseUrl}/data-sources/cloud/aws

  Sign in:   ${EMAIL} / ${PASSWORD}
${
  empty
    ? `  Empty workspace (DEV_AWS_EMPTY): no AWS accounts and no data yet.`
    : `  Accounts:  "Acme production" (${PROD}; us-east-1, eu-west-1): polled through its OpsvornIntegration
             role, with metric streams, CloudWatch Logs and EventBridge events through Firehose
             (${seeded.records} metric records, ${seeded.logs.toLocaleString('en-US')} log events, ${seeded.events} events of history)
             "Acme sandbox" (${SANDBOX}) fails on purpose and logs a poll warning every minute
             (${seeded.sandbox.split(':')[0]})
  Story:     the orders database slows down every 20 minutes (one is under way; the next starts at ${clock(FIRST_INCIDENT + INCIDENT_EVERY)}):
             checkout-api fails, 5XXs climb and the ${ALARM} alarm alerts the Storefront service
             about a minute in, then recovers 5 minutes later. checkout-api and orders-api deploy
             every 40 minutes; GuardDuty reports the bastion hourly.`
}
  Fake AWS:  ${fakeServer.url} (STS, CloudWatch, EC2, tagging). To add an account yourself, use
             Accounts → Add account with the role ${ROLE(STAGING)}
             (it trusts any external ID) and ${fakeServer.url} as the endpoint URL under
             Advanced. This server's own AWS credentials are the fake's access key.
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await story?.stop();
  setSnsFetcher(null);
  await opsvorn.close().catch(() => undefined);
  await fakeServer.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
