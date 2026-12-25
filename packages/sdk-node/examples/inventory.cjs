'use strict';

// "inventory": a CommonJS Fastify 5 service with pino logs (Fastify's own logger) and a Postgres data
// layer (an in-memory store when DATABASE_URL is not set). Nothing in here is Opsvorn-specific except
// the optional custom metrics and spans: start it with the SDK preloaded and every request, query,
// log line and error reaches Opsvorn.
//
//   OPSVORN_ENDPOINT=http://localhost:3000 OPSVORN_INGEST_KEY=vgi_... OPSVORN_SERVICE=inventory \
//     node -r @opsvorn/sdk-node/register examples/inventory.cjs
//
// GET /health, GET /items, GET /items/:sku, POST /reserve {sku, quantity}, GET /reports/slow.
// Every FAIL_EVERY-th reservation fails with a WarehouseSyncError (0 turns that off).

const opsvorn = require('@opsvorn/sdk-node');
const Fastify = require('fastify');

const PORT = Number(process.env.PORT ?? 14108);
const HOST = process.env.HOST || '127.0.0.1';
const FAIL_EVERY = Number(process.env.FAIL_EVERY ?? 9);
const RESTOCK_INTERVAL_MS = Number(process.env.RESTOCK_INTERVAL_MS ?? 20_000);
const LOW_STOCK = 5;
const RESTOCK_AMOUNT = 20;

const CATALOG = [
  { sku: 'SKU-1001', name: 'Trail running shoes', price: 129, stock: 40 },
  { sku: 'SKU-1002', name: 'Merino wool socks', price: 18.5, stock: 120 },
  { sku: 'SKU-1003', name: 'Packable rain jacket', price: 89, stock: 25 },
  { sku: 'SKU-1004', name: 'Insulated water bottle', price: 32, stock: 60 },
  { sku: 'SKU-1005', name: 'Headlamp 400 lm', price: 44, stock: 35 },
  { sku: 'SKU-1006', name: 'Ultralight tent', price: 349, stock: 3 },
];

class UnknownSkuError extends Error {
  constructor(sku) {
    super(`unknown SKU ${sku}`);
    this.name = 'UnknownSkuError';
  }
}

class OutOfStockError extends Error {
  constructor(sku, available) {
    super(`only ${available} of ${sku} left`);
    this.name = 'OutOfStockError';
    this.available = available;
  }
}

class WarehouseSyncError extends Error {
  constructor(message, warehouse) {
    super(message);
    this.name = 'WarehouseSyncError';
    this.warehouse = warehouse;
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function postgresStore(connectionString) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString, max: 4 });
  const columns = 'sku, name, price::float8 AS price, stock';
  return {
    kind: 'postgres',
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS inventory_items (
        sku text PRIMARY KEY,
        name text NOT NULL,
        price numeric(10, 2) NOT NULL,
        stock integer NOT NULL CHECK (stock >= 0),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS inventory_reservations (
        id bigserial PRIMARY KEY,
        sku text NOT NULL REFERENCES inventory_items (sku),
        quantity integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
      for (const item of CATALOG) {
        await pool.query('INSERT INTO inventory_items (sku, name, price, stock) VALUES ($1, $2, $3, $4) ON CONFLICT (sku) DO NOTHING', [
          item.sku,
          item.name,
          item.price,
          item.stock,
        ]);
      }
    },
    async list() {
      const { rows } = await pool.query(`SELECT ${columns} FROM inventory_items ORDER BY sku`);
      return rows;
    },
    async get(sku) {
      const { rows } = await pool.query(`SELECT ${columns} FROM inventory_items WHERE sku = $1`, [sku]);
      return rows[0];
    },
    async reserve(sku, quantity, confirm) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const updated = await client.query(
          'UPDATE inventory_items SET stock = stock - $2, updated_at = now() WHERE sku = $1 AND stock >= $2 RETURNING stock',
          [sku, quantity],
        );
        if (updated.rowCount === 0) {
          const { rows } = await client.query('SELECT stock FROM inventory_items WHERE sku = $1', [sku]);
          throw rows.length ? new OutOfStockError(sku, rows[0].stock) : new UnknownSkuError(sku);
        }
        const inserted = await client.query('INSERT INTO inventory_reservations (sku, quantity) VALUES ($1, $2) RETURNING id', [sku, quantity]);
        await confirm();
        await client.query('COMMIT');
        return { reservationId: `res_${inserted.rows[0].id}`, remaining: updated.rows[0].stock };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async report() {
      await pool.query('SELECT pg_sleep(0.4)');
      const { rows } = await pool.query(
        `SELECT count(*)::int AS items, coalesce(sum(stock), 0)::int AS units, coalesce(sum(stock * price), 0)::float8 AS value,
                count(*) FILTER (WHERE stock <= $1)::int AS low
           FROM inventory_items`,
        [LOW_STOCK],
      );
      return rows[0];
    },
    async restock() {
      const { rows } = await pool.query(
        'UPDATE inventory_items SET stock = stock + $2, updated_at = now() WHERE stock <= $1 RETURNING sku, stock',
        [LOW_STOCK, RESTOCK_AMOUNT],
      );
      return rows;
    },
    close: () => pool.end(),
  };
}

// Same interface, kept in memory. Its operations are wrapped in spans so traces still show the
// data layer.
function memoryStore() {
  const items = new Map(CATALOG.map((item) => [item.sku, { ...item }]));
  let nextReservation = 1;
  const op = (name, attributes, fn) =>
    opsvorn.trace(`inventory.store ${name}`, { attributes: { 'inventory.store': 'memory', ...attributes } }, async () => {
      await delay(1 + Math.random() * 4);
      return fn();
    });
  return {
    kind: 'memory',
    init: () => op('init', {}, () => undefined),
    list: () => op('list', {}, () => [...items.values()].map((item) => ({ ...item }))),
    get: (sku) => op('get', { 'inventory.sku': sku }, () => (items.has(sku) ? { ...items.get(sku) } : undefined)),
    reserve: (sku, quantity, confirm) =>
      op('reserve', { 'inventory.sku': sku }, async () => {
        const item = items.get(sku);
        if (!item) throw new UnknownSkuError(sku);
        if (item.stock < quantity) throw new OutOfStockError(sku, item.stock);
        await confirm();
        item.stock -= quantity;
        return { reservationId: `res_${nextReservation++}`, remaining: item.stock };
      }),
    report: () =>
      op('report', {}, async () => {
        await delay(400);
        const all = [...items.values()];
        return {
          items: all.length,
          units: all.reduce((n, item) => n + item.stock, 0),
          value: all.reduce((n, item) => n + item.stock * item.price, 0),
          low: all.filter((item) => item.stock <= LOW_STOCK).length,
        };
      }),
    restock: () =>
      op('restock', {}, () =>
        [...items.values()]
          .filter((item) => item.stock <= LOW_STOCK)
          .map((item) => {
            item.stock += RESTOCK_AMOUNT;
            return { sku: item.sku, stock: item.stock };
          }),
      ),
    close: async () => {},
  };
}

const store = process.env.DATABASE_URL ? postgresStore(process.env.DATABASE_URL) : memoryStore();
const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' } });
let reservations = 0;

async function pushToWarehouse(sku, quantity, attempt) {
  await delay(5 + Math.random() * 20);
  if (FAIL_EVERY > 0 && attempt % FAIL_EVERY === 0) {
    throw new WarehouseSyncError(`warehouse eu-west-2 rejected the reservation of ${quantity} x ${sku}: lock timeout`, 'eu-west-2');
  }
}

function syncWarehouse(sku, quantity, attempt) {
  return opsvorn.trace('warehouse.sync', { kind: 'client', attributes: { 'peer.service': 'warehouse', 'inventory.sku': sku } }, () =>
    pushToWarehouse(sku, quantity, attempt),
  );
}

async function health() {
  return { status: 'ok', store: store.kind };
}

async function listItems() {
  const items = await store.list();
  return { items, count: items.length };
}

async function getItem(request, reply) {
  const item = await store.get(request.params.sku);
  if (!item) {
    request.log.warn({ sku: request.params.sku }, 'item not found');
    return reply.code(404).send({ error: 'not_found', sku: request.params.sku });
  }
  return item;
}

async function reserveStock(request, reply) {
  const { sku, quantity } = request.body;
  const attempt = ++reservations;
  try {
    const result = await store.reserve(sku, quantity, () => syncWarehouse(sku, quantity, attempt));
    opsvorn.metrics.increment('inventory.reservations', 1, { result: 'reserved' });
    opsvorn.metrics.gauge('inventory.stock.remaining', result.remaining, { sku });
    request.log.info({ sku, quantity, reservationId: result.reservationId, remaining: result.remaining }, 'stock reserved');
    return reply.code(201).send(result);
  } catch (err) {
    if (err instanceof OutOfStockError) {
      opsvorn.metrics.increment('inventory.reservations', 1, { result: 'out_of_stock' });
      request.log.warn({ sku, quantity, available: err.available }, 'not enough stock');
      return reply.code(409).send({ error: 'out_of_stock', sku, available: err.available });
    }
    if (err instanceof UnknownSkuError) {
      opsvorn.metrics.increment('inventory.reservations', 1, { result: 'unknown_sku' });
      return reply.code(404).send({ error: 'not_found', sku });
    }
    opsvorn.metrics.increment('inventory.reservations', 1, { result: 'failed' });
    throw err;
  }
}

async function stockReport() {
  return { ...(await store.report()), generatedAt: new Date().toISOString() };
}

app.get('/health', health);
app.get('/items', listItems);
app.get('/items/:sku', getItem);
app.post(
  '/reserve',
  {
    schema: {
      body: {
        type: 'object',
        required: ['sku', 'quantity'],
        properties: { sku: { type: 'string', minLength: 1 }, quantity: { type: 'integer', minimum: 1, maximum: 100 } },
      },
    },
  },
  reserveStock,
);
app.get('/reports/slow', stockReport);

async function reportStock() {
  for (const item of await store.list()) opsvorn.metrics.gauge('inventory.stock.remaining', item.stock, { sku: item.sku });
}

function restock() {
  return opsvorn.trace('inventory.restock', { root: true }, async (span) => {
    const restocked = await store.restock();
    span.setAttribute('inventory.restocked', restocked.length);
    if (restocked.length) app.log.info({ skus: restocked.map((item) => item.sku) }, 'restocked low items');
    await reportStock();
  });
}

async function main() {
  await opsvorn.trace('inventory.migrate', { root: true }, async () => {
    await store.init();
    await reportStock();
  });
  await app.listen({ port: PORT, host: HOST });
  const timer = setInterval(() => restock().catch((err) => app.log.error({ err }, 'restock failed')), RESTOCK_INTERVAL_MS);
  timer.unref();

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    clearInterval(timer);
    try {
      await app.close();
      await store.close();
    } finally {
      // The SDK installs no signal handlers: flush what is buffered before exiting.
      await opsvorn.shutdown();
      process.exit(0);
    }
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  console.log(`inventory (${store.kind} store) listening on http://${HOST}:${app.server.address().port}`);
}

main().catch((err) => {
  app.log.error({ err }, 'inventory failed to start');
  process.exitCode = 1;
  app.close().finally(() => store.close().catch(() => {}));
});
