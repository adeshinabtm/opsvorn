// Started with `--import @opsvorn/sdk-node/register` by test/hooks.test.js: a fastify app using winston,
// ioredis (named import), the OpenTelemetry API and the SDK's ESM API, calling itself through fetch,
// then exiting. Line numbers of the routes are asserted.
import Fastify from 'fastify';
import winston from 'winston';
import { Redis } from 'ioredis';
import { trace as otel } from '@opentelemetry/api';
import { trace, metrics } from '@opsvorn/sdk-node';

const logger = winston.createLogger({ format: winston.format.json(), transports: [new winston.transports.Console()] });
const redis = new Redis({ host: '127.0.0.1', port: Number(process.env.REDIS_PORT), maxRetriesPerRequest: 1 });
const tracer = otel.getTracer('pricing-lib', '2.0.0');

const app = Fastify();
app.get('/orders/:id', async function getOrder(request) {
  const id = request.params.id;
  await redis.get(`order:${id}`);
  const total = await tracer.startActiveSpan('price order', async (span) => {
    span.setAttribute('order.id', id);
    logger.info('pricing order', { orderId: id });
    const tax = await trace('compute tax', async () => 4.2);
    span.end();
    return 37.8 + tax;
  });
  metrics.increment('orders.priced', 1, { route: 'orders' });
  return { id, total };
});
app.get('/broken', async function brokenRoute() {
  throw new TypeError('tax table missing');
});

await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${app.server.address().port}`;
const statuses = {};
for (const path of ['/orders/17', '/broken']) {
  const res = await fetch(base + path);
  await res.text();
  statuses[path] = res.status;
}
process.stderr.write(`${JSON.stringify({ statuses })}\n`);
await app.close();
redis.disconnect();
