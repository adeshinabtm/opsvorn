// AWS for `pnpm demo` (scripts/aws-sim.ts): "Acme production" polled through its OpsvornIntegration
// role on a fake AWS, with CloudWatch metric streams, CloudWatch Logs and EventBridge events
// delivered through Firehose. Every 20 minutes the orders database slows down and a CloudWatch
// alarm on the load balancer's 5XX count pages Storefront through SNS, then recovers.
import { serveFakeAws } from '../test/fixtures/aws/fake-aws';
import { ALARM, fake, INCIDENT_EVERY, PROD, seedAwsStory } from './aws-sim';
import type { DemoSeed } from './demo-kit';

type Json = Record<string, any>;

export const seed: DemoSeed = async (kit) => {
  const app = kit.app;
  if (!app) throw new Error('the AWS deliveries need the Fastify app (DemoKit.app)');
  const server = await serveFakeAws(fake);
  try {
    const services = await kit.api<Json[]>('GET', '/services');
    const storefront = services.find((s) => s.name === 'Storefront');
    const story = await seedAwsStory(
      { app, ctx: kit.ctx, api: kit.api },
      {
        endpointUrl: server.url,
        // The demo's own process has no AWS credentials: the account carries the fake's access key.
        accountKeys: true,
        serviceId: storefront ? String(storefront.id) : undefined,
        ingestToken: await kit.ingestKey('AWS Firehose'),
        log: kit.log,
      },
    );
    const { records, logs, events } = story.seeded;
    return {
      lines: [
        `AWS:          "Acme production" (${PROD}, us-east-1 and eu-west-1) is polled and streams metrics, logs and`,
        `              EventBridge events through Firehose (${records} metric records, ${logs.toLocaleString('en-US')} log events, ${events} events of`,
        `              history); the ${ALARM} alarm pages ${storefront ? 'Storefront' : 'a new Storefront service'} every ${INCIDENT_EVERY / 60_000} minutes (/data-sources/cloud/aws)`,
      ],
      start: story.start,
      stop: async () => {
        await story.stop();
        await server.close().catch(() => undefined);
      },
    };
  } catch (err) {
    await server.close().catch(() => undefined);
    throw err;
  }
};
