// "storefront": an ES module Express 5 service with winston JSON logs. It calls the inventory
// service with both fetch and http.get, so one checkout is a single trace across both services.
// Nothing in here is Opsvorn-specific except the optional custom metrics and the pricing span:
//
//   OPSVORN_ENDPOINT=http://localhost:3000 OPSVORN_INGEST_KEY=vgi_... OPSVORN_SERVICE=storefront \
//     node --import @opsvorn/sdk-node/register examples/storefront.mjs
//
// GET /health, GET /, GET /products/:sku, POST /checkout {sku, quantity?, coupon?, currency?},
// GET /slow. Unknown coupon codes hit a deliberate bug (a TypeError).

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import express from 'express';
import winston from 'winston';
import opsvorn from '@opsvorn/sdk-node';

const PORT = Number(process.env.PORT ?? 14008);
const HOST = process.env.HOST || '127.0.0.1';
const INVENTORY_URL = (process.env.INVENTORY_URL || 'http://127.0.0.1:14108').replace(/\/+$/, '');

const COUPONS = { WELCOME10: { percent: 10 }, SPRING25: { percent: 25 } };

class UpstreamError extends Error {
  constructor(message, status, options) {
    super(message, options);
    this.name = 'UpstreamError';
    this.status = status;
  }
}

// winston's json format prints Error values as {}; keep their type and message readable.
const readableErrors = winston.format((info) => {
  for (const [key, value] of Object.entries(info)) {
    if (value instanceof Error) info[key] = { type: value.name, message: value.message, stack: value.stack };
  }
  return info;
});

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  defaultMeta: { component: 'storefront' },
  format: winston.format.combine(winston.format.timestamp(), readableErrors(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { accept: 'application/json' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined });
        } catch (err) {
          reject(new UpstreamError(`invalid JSON from ${url}`, res.statusCode, { cause: err }));
        }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error(`GET ${url} timed out`)));
    req.on('error', (err) => reject(new UpstreamError(`inventory unreachable: ${err.message}`, 0, { cause: err })));
  });
}

async function inventory(path, init) {
  let res;
  try {
    res = await fetch(`${INVENTORY_URL}${path}`, { ...init, signal: AbortSignal.timeout(5000) });
  } catch (err) {
    throw new UpstreamError(`inventory unreachable: ${err.message}`, 0, { cause: err });
  }
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, body };
}

function applyCoupon(subtotal, code) {
  if (!code) return subtotal;
  const coupon = COUPONS[code.toUpperCase()];
  // Deliberate bug for the demo: unknown codes are not rejected, so this throws a TypeError.
  return Math.round(subtotal * (100 - coupon.percent)) / 100;
}

const app = express();
app.use(express.json());

app.get('/health', function health(req, res) {
  res.json({ status: 'ok' });
});

app.get('/', async function home(req, res) {
  const { status, body } = await inventory('/items');
  if (status !== 200) throw new UpstreamError(`inventory answered ${status}`, status);
  res.json({ store: 'Opsvorn Outfitters', products: body.items.map(({ sku, name, price, stock }) => ({ sku, name, price, inStock: stock > 0 })) });
});

app.get('/products/:sku', async function productPage(req, res) {
  const { sku } = req.params;
  const { status, body } = await getJson(`${INVENTORY_URL}/items/${encodeURIComponent(sku)}`);
  if (status === 404) {
    logger.warn('product not found', { sku });
    return res.status(404).json({ error: 'not_found', sku });
  }
  if (status !== 200) throw new UpstreamError(`inventory answered ${status}`, status);
  res.json(body);
});

app.post('/checkout', async function checkout(req, res) {
  const { sku, quantity = 1, coupon, currency = 'USD' } = req.body ?? {};
  if (typeof sku !== 'string' || !Number.isInteger(quantity) || quantity < 1) {
    return res.status(400).json({ error: 'sku and a positive integer quantity are required' });
  }
  const item = await getJson(`${INVENTORY_URL}/items/${encodeURIComponent(sku)}`);
  if (item.status === 404) return res.status(404).json({ error: 'not_found', sku });
  if (item.status !== 200) throw new UpstreamError(`inventory answered ${item.status}`, item.status);

  const total = opsvorn.trace('storefront.price_cart', (span) => {
    span.setAttributes({ 'cart.sku': sku, 'cart.quantity': quantity, 'cart.coupon': coupon ?? '' });
    const amount = applyCoupon(item.body.price * quantity, coupon);
    span.setAttribute('cart.total', amount);
    return amount;
  });

  const reservation = await inventory('/reserve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sku, quantity }),
  });
  if (reservation.status === 409) {
    opsvorn.metrics.increment('storefront.checkouts', 1, { result: 'out_of_stock' });
    logger.warn('checkout rejected: out of stock', { sku, quantity, available: reservation.body.available });
    return res.status(409).json({ error: 'out_of_stock', sku, available: reservation.body.available });
  }
  if (!reservation.ok) {
    opsvorn.metrics.increment('storefront.checkouts', 1, { result: 'failed' });
    throw new UpstreamError(`inventory could not reserve ${quantity} x ${sku}: HTTP ${reservation.status}`, reservation.status);
  }
  const orderId = `ord_${randomUUID().slice(0, 8)}`;
  opsvorn.metrics.increment('storefront.checkouts', 1, { result: 'completed' });
  opsvorn.metrics.histogram('storefront.order.value', total, { currency });
  logger.info('order placed', { orderId, sku, quantity, total, currency, reservationId: reservation.body.reservationId });
  res.status(201).json({ orderId, sku, quantity, total, currency, reservationId: reservation.body.reservationId });
});

app.get('/slow', async function slowReport(req, res) {
  const { status, body } = await inventory('/reports/slow');
  res.status(status === 200 ? 200 : 502).json(body);
});

app.use(function errorHandler(err, req, res, next) {
  const status = err instanceof UpstreamError ? 502 : 500;
  logger.error('request failed', { method: req.method, path: req.path, status, error: err });
  if (res.headersSent) return next(err);
  res.status(status).json({ error: status === 502 ? 'bad_gateway' : 'internal_error', message: err.message });
});

const server = app.listen(PORT, HOST, (err) => {
  if (err) {
    logger.error('storefront failed to start', { error: err });
    process.exitCode = 1;
    return;
  }
  console.log(`storefront listening on http://${HOST}:${server.address().port} (inventory: ${INVENTORY_URL})`);
});

let stopping = false;
async function stop(signal) {
  if (stopping) return;
  stopping = true;
  logger.info('shutting down', { signal });
  server.close();
  server.closeIdleConnections();
  // The SDK installs no signal handlers: flush what is buffered before exiting.
  await opsvorn.shutdown();
  process.exit(0);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
