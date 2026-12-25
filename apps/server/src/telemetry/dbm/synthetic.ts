// A simulated PostgreSQL primary and replica behind the demo's Acme shop (pg-primary.shop.internal,
// pg-replica.shop.internal), used by the demo, the dev script and tests in place of a real server.
//
// Everything is a deterministic function of time, so live collection and the history backfill see
// the same numbers. Counters are per-minute rates summed into prefix sums; activity snapshots are
// drawn from a PRNG seeded by the 10-second slot. The story follows the demo: checkout 2.15.0
// (3h07m before the story anchor) drops orders_created_at_idx and starts locking inventory rows one
// by one; the Stripe outage (34 minutes before the anchor) keeps those locks and payment
// transactions open while checkout waits for payments.
import { type DbmColumn, type DbmServerInfo, type DbmTableInfo, querySignature } from '../../shared/dbm';
import type { CountOptions, DbmSource, RawActivity, RawDatabaseStats, RawIndexStats, RawReplication, RawSession, RawStatement, RawTableStats } from './source';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export type SyntheticRole = 'primary' | 'replica';

export interface SyntheticStory {
  anchor: number;
  checkoutDeploy: number;
  outageStart: number;
  outageEnd: number;
}

export function syntheticStory(anchor: number): SyntheticStory {
  return { anchor, checkoutDeploy: anchor - (3 * HOUR + 7 * MIN), outageStart: anchor - 34 * MIN, outageEnd: anchor + 30 * MIN };
}

/** Hosts of the simulated servers (the demo shop's spans use the same server.address). */
export const SYNTHETIC_HOSTS: Record<string, SyntheticRole> = {
  'pg-primary.shop.internal': 'primary',
  'pg-replica.shop.internal': 'replica',
};

// ---------------------------------------------------------------------------- randomness

function h32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
}

/** Uniform in [0, 1) from a key. */
const unit = (key: string) => h32(key) / 4294967296;
/** Uniform in [-1, 1) from a key. */
const signed = (key: string) => unit(key) * 2 - 1;

class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 1;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.next() * list.length)]!;
  }
  hex(n: number): string {
    let s = '';
    while (s.length < n) s += Math.floor(this.next() * 16).toString(16);
    return s;
  }
  uuid(): string {
    const h = this.hex(32);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  poisson(lambda: number): number {
    if (lambda <= 0) return 0;
    const l = Math.exp(-Math.min(lambda, 30));
    let k = 0;
    let p = 1;
    do {
      k++;
      p *= this.next();
    } while (p > l && k < 40);
    return k - 1;
  }
}

// ---------------------------------------------------------------------------- statements

interface Segment {
  from?: number;
  to?: number;
  mult?: number;
  meanMs: number;
  rows: number;
  hit: number;
  read: number;
  temp?: number;
}

type Wait = [type: string | null, event: string | null, weight: number];

interface StatementDef {
  key: string;
  query: string;
  sample: (r: Rng, t: number) => string;
  user: string;
  app: string;
  client: string;
  /** Calls per second before the diurnal swing. */
  rate: number;
  kind: 'read' | 'insert' | 'update' | 'delete';
  segments: (s: SyntheticStory) => Segment[];
  waits: Wait[];
  plan?: (s: SyntheticStory, t: number, text: string) => unknown;
}

const PRODUCTS = [1042, 2207, 3371, 4410, 5123, 6688, 7002, 8150, 9311, 1187];
const CPU: Wait = [null, null, 70];

const node = (type: string, cost: [number, number], rows: number, width: number, extra: Record<string, unknown> = {}, plans?: unknown[]) => ({
  'Node Type': type,
  'Startup Cost': cost[0],
  'Total Cost': cost[1],
  'Plan Rows': rows,
  'Plan Width': width,
  ...extra,
  ...(plans ? { Plans: plans } : {}),
});
const doc = (plan: unknown) => [{ Plan: plan }];
const literal = (text: string, re: RegExp, fallback: string) => re.exec(text)?.[1] ?? fallback;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

const PRIMARY: StatementDef[] = [
  {
    key: 'carts',
    query: 'SELECT c.id, i.product_id, i.quantity FROM carts c JOIN cart_items i ON i.cart_id = c.id WHERE c.session_id = $1',
    sample: (r) => `SELECT c.id, i.product_id, i.quantity FROM carts c JOIN cart_items i ON i.cart_id = c.id WHERE c.session_id = 'sess_${r.hex(12)}'`,
    user: 'shop_app',
    app: 'checkout',
    client: '10.42.1.17',
    rate: 5.2,
    kind: 'read',
    segments: () => [{ meanMs: 3.1, rows: 2.6, hit: 14, read: 0.05 }],
    waits: [CPU, ['IO', 'DataFileRead', 12], ['Client', 'ClientWrite', 6]],
    plan: (_s, _t, text) =>
      doc(
        node('Nested Loop', [0.85, 24.6], 3, 20, { 'Join Type': 'Inner' }, [
          node('Index Scan', [0.42, 8.44], 1, 8, {
            'Parent Relationship': 'Outer',
            'Index Name': 'carts_session_id_idx',
            'Relation Name': 'carts',
            Alias: 'c',
            'Index Cond': `(session_id = '${literal(text, /session_id = '([^']+)'/, 'sess_0')}'::text)`,
          }),
          node('Index Scan', [0.43, 16.1], 3, 16, {
            'Parent Relationship': 'Inner',
            'Index Name': 'cart_items_cart_id_idx',
            'Relation Name': 'cart_items',
            Alias: 'i',
            'Index Cond': '(cart_id = c.id)',
          }),
        ]),
      ),
  },
  {
    key: 'inventory_lock',
    query: 'SELECT available FROM inventory WHERE product_id = $1 FOR UPDATE',
    sample: (r) => `SELECT available FROM inventory WHERE product_id = ${r.pick(PRODUCTS)} FOR UPDATE`,
    user: 'shop_app',
    app: 'checkout',
    client: '10.42.1.17',
    rate: 13.5,
    kind: 'update',
    segments: (s) => [
      { from: s.checkoutDeploy, to: s.outageStart, meanMs: 14, rows: 1, hit: 5, read: 0.02 },
      { from: s.outageStart, to: s.outageEnd, meanMs: 96, rows: 1, hit: 5, read: 0.02 },
      { from: s.outageEnd, meanMs: 16, rows: 1, hit: 5, read: 0.02 },
    ],
    waits: [CPU, ['Lock', 'transactionid', 45], ['Lock', 'tuple', 10], ['LWLock', 'LockManager', 4]],
    plan: (_s, _t, text) =>
      doc(
        node('LockRows', [0.29, 8.32], 1, 14, {}, [
          node('Index Scan', [0.29, 8.31], 1, 14, {
            'Parent Relationship': 'Outer',
            'Index Name': 'inventory_pkey',
            'Relation Name': 'inventory',
            Alias: 'inventory',
            'Index Cond': `(product_id = ${literal(text, /product_id = (\d+)/, '1042')})`,
          }),
        ]),
      ),
  },
  {
    key: 'inventory_batch',
    query: 'SELECT product_id, available FROM inventory WHERE product_id IN ($1, $2, $3)',
    sample: (r) => `SELECT product_id, available FROM inventory WHERE product_id IN (${[r.pick(PRODUCTS), r.pick(PRODUCTS), r.pick(PRODUCTS)].join(', ')})`,
    user: 'shop_app',
    app: 'checkout',
    client: '10.42.1.17',
    rate: 4.6,
    kind: 'read',
    segments: (s) => [{ to: s.checkoutDeploy, meanMs: 4.4, rows: 2.9, hit: 9, read: 0.03 }],
    waits: [CPU],
    plan: (_s, _t, text) =>
      doc(
        node('Index Scan', [0.29, 13.02], 3, 12, {
          'Index Name': 'inventory_pkey',
          'Relation Name': 'inventory',
          Alias: 'inventory',
          'Index Cond': `(product_id = ANY ('{${literal(text, /IN \(([^)]+)\)/, '1042, 2207').replace(/\s/g, '')}}'::bigint[]))`,
        }),
      ),
  },
  {
    key: 'payment_methods',
    query: 'SELECT id, token, brand FROM payment_methods WHERE customer_id = $1 AND is_default',
    sample: (r) => `SELECT id, token, brand FROM payment_methods WHERE customer_id = ${r.int(1000, 99999)} AND is_default`,
    user: 'shop_app',
    app: 'payments',
    client: '10.42.2.31',
    rate: 4.4,
    kind: 'read',
    segments: () => [{ meanMs: 2.1, rows: 1, hit: 6, read: 0.04 }],
    waits: [CPU, ['IO', 'DataFileRead', 8]],
    plan: (_s, _t, text) =>
      doc(
        node('Index Scan', [0.42, 8.45], 1, 52, {
          'Index Name': 'payment_methods_customer_id_idx',
          'Relation Name': 'payment_methods',
          Alias: 'payment_methods',
          'Index Cond': `(customer_id = ${literal(text, /customer_id = (\d+)/, '4242')})`,
          Filter: 'is_default',
        }),
      ),
  },
  {
    key: 'payments_insert',
    query: 'INSERT INTO payments (order_ref, amount_cents, currency, status) VALUES ($1, $2, $3, $4)',
    sample: (r) => `INSERT INTO payments (order_ref, amount_cents, currency, status) VALUES ('ord_${r.hex(10)}', ${r.int(900, 24000)}, 'USD', 'captured')`,
    user: 'shop_app',
    app: 'payments',
    client: '10.42.2.31',
    rate: 4.4,
    kind: 'insert',
    segments: (s) => [
      { to: s.outageStart, meanMs: 3.3, rows: 1, hit: 11, read: 0.02 },
      { from: s.outageStart, to: s.outageEnd, mult: 0.62, meanMs: 7.8, rows: 1, hit: 11, read: 0.02 },
      { from: s.outageEnd, meanMs: 3.4, rows: 1, hit: 11, read: 0.02 },
    ],
    waits: [CPU, ['LWLock', 'WALWrite', 14], ['IO', 'WALSync', 10]],
    plan: () => doc(node('ModifyTable', [0, 0.01], 0, 0, { Operation: 'Insert', 'Relation Name': 'payments', Alias: 'payments' }, [node('Result', [0, 0.01], 1, 76, { 'Parent Relationship': 'Outer' })])),
  },
  {
    key: 'orders_insert',
    query: 'INSERT INTO orders (id, session_id, total_cents, status) VALUES ($1, $2, $3, $4)',
    sample: (r) => `INSERT INTO orders (id, session_id, total_cents, status) VALUES ('${r.uuid()}', 'sess_${r.hex(12)}', ${r.int(900, 24000)}, 'paid')`,
    user: 'shop_app',
    app: 'checkout',
    client: '10.42.1.17',
    rate: 4.5,
    kind: 'insert',
    segments: (s) => [
      { to: s.outageStart, meanMs: 4.1, rows: 1, hit: 13, read: 0.03 },
      { from: s.outageStart, to: s.outageEnd, mult: 0.64, meanMs: 4.6, rows: 1, hit: 13, read: 0.03 },
      { from: s.outageEnd, meanMs: 4.1, rows: 1, hit: 13, read: 0.03 },
    ],
    waits: [CPU, ['LWLock', 'WALWrite', 12], ['IO', 'WALSync', 8]],
    plan: () => doc(node('ModifyTable', [0, 0.01], 0, 0, { Operation: 'Insert', 'Relation Name': 'orders', Alias: 'orders' }, [node('Result', [0, 0.01], 1, 92, { 'Parent Relationship': 'Outer' })])),
  },
  {
    key: 'orders_update',
    query: 'UPDATE orders SET status = $1, updated_at = now() WHERE id = $2',
    sample: (r) => `UPDATE orders SET status = 'fulfilling', updated_at = now() WHERE id = '${r.uuid()}'`,
    user: 'shop_app',
    app: 'order-worker',
    client: '10.42.3.9',
    rate: 4.3,
    kind: 'update',
    segments: () => [{ meanMs: 3.5, rows: 1, hit: 9, read: 0.04 }],
    waits: [CPU, ['LWLock', 'WALWrite', 8], ['Lock', 'tuple', 3]],
    plan: (_s, _t, text) =>
      doc(
        node('ModifyTable', [0.43, 8.46], 0, 0, { Operation: 'Update', 'Relation Name': 'orders', Alias: 'orders' }, [
          node('Index Scan', [0.43, 8.46], 1, 46, {
            'Parent Relationship': 'Outer',
            'Index Name': 'orders_pkey',
            'Relation Name': 'orders',
            Alias: 'orders',
            'Index Cond': `(id = '${literal(text, /id = '([^']+)'/, '00000000-0000-4000-a000-000000000000')}'::uuid)`,
          }),
        ]),
      ),
  },
  {
    key: 'price',
    query: 'SELECT price_cents, stock FROM products WHERE id = $1',
    sample: (r) => `SELECT price_cents, stock FROM products WHERE id = ${r.pick(PRODUCTS)}`,
    user: 'shop_app',
    app: 'checkout',
    client: '10.42.1.17',
    rate: 12.6,
    kind: 'read',
    segments: () => [{ meanMs: 2.3, rows: 1, hit: 4, read: 0.01 }],
    waits: [CPU],
    plan: (_s, _t, text) =>
      doc(
        node('Index Scan', [0.29, 8.3], 1, 8, {
          'Index Name': 'products_pkey',
          'Relation Name': 'products',
          Alias: 'products',
          'Index Cond': `(id = ${literal(text, /id = (\d+)/, '1042')})`,
        }),
      ),
  },
  {
    key: 'health',
    query: 'SELECT $1',
    sample: () => 'SELECT 1',
    user: 'shop_app',
    app: 'checkout',
    client: '10.42.1.17',
    rate: 2,
    kind: 'read',
    segments: () => [{ meanMs: 0.04, rows: 1, hit: 0, read: 0 }],
    waits: [CPU],
    plan: () => doc(node('Result', [0, 0.01], 1, 4)),
  },
  {
    key: 'revenue_report',
    query: 'SELECT date_trunc($1, created_at) AS day, count(*), sum(total_cents) FROM orders WHERE status = $2 AND created_at >= $3 GROUP BY 1 ORDER BY 1',
    sample: (_r, t) =>
      `SELECT date_trunc('day', created_at) AS day, count(*), sum(total_cents) FROM orders WHERE status = 'paid' AND created_at >= '${day(t - 30 * DAY)}' GROUP BY 1 ORDER BY 1`,
    user: 'analytics',
    app: 'metabase',
    client: '10.42.9.4',
    rate: 0.21,
    kind: 'read',
    segments: (s) => [
      { to: s.checkoutDeploy, meanMs: 118, rows: 30, hit: 2600, read: 140 },
      { from: s.checkoutDeploy, meanMs: 860, rows: 30, hit: 21000, read: 9400 },
    ],
    waits: [
      [null, null, 40],
      ['IO', 'DataFileRead', 55],
      ['IO', 'BufFileWrite', 5],
    ],
    plan: (s, t, text) => {
      const since = literal(text, /created_at >= '([^']+)'/, day(t - 30 * DAY));
      const scan =
        t < s.checkoutDeploy
          ? node('Index Scan', [0.43, 9120.4], 81000, 14, {
              'Parent Relationship': 'Outer',
              'Index Name': 'orders_created_at_idx',
              'Relation Name': 'orders',
              Alias: 'orders',
              'Index Cond': `(created_at >= '${since} 00:00:00+00'::timestamp with time zone)`,
              Filter: "(status = 'paid'::text)",
            })
          : node('Seq Scan', [0, 60452.8], 81000, 14, {
              'Parent Relationship': 'Outer',
              'Relation Name': 'orders',
              Alias: 'orders',
              Filter: `((created_at >= '${since} 00:00:00+00'::timestamp with time zone) AND (status = 'paid'::text))`,
            });
      const base = t < s.checkoutDeploy ? 9120.4 : 60452.8;
      return doc(
        node('Sort', [base + 731.2, base + 731.3], 30, 24, { 'Sort Key': ["(date_trunc('day'::text, created_at))"] }, [
          node('HashAggregate', [base + 607.5, base + 729.1], 30, 24, { 'Parent Relationship': 'Outer', Strategy: 'Hashed', 'Group Key': ["date_trunc('day'::text, created_at)"] }, [scan]),
        ]),
      );
    },
  },
  {
    key: 'warehouse_export',
    query: 'SELECT o.id, o.total_cents, o.status, p.status AS payment_status FROM orders o JOIN payments p ON p.order_ref = o.id::text WHERE o.created_at >= $1 ORDER BY o.created_at',
    sample: (_r, t) =>
      `SELECT o.id, o.total_cents, o.status, p.status AS payment_status FROM orders o JOIN payments p ON p.order_ref = o.id::text WHERE o.created_at >= '${day(t - DAY)} 00:00:00+00' ORDER BY o.created_at`,
    user: 'analytics',
    app: 'warehouse-sync',
    client: '10.42.9.12',
    rate: 0.05,
    kind: 'read',
    segments: () => [{ meanMs: 2350, rows: 52000, hit: 41000, read: 900, temp: 7400 }],
    waits: [
      [null, null, 30],
      ['IO', 'BufFileWrite', 35],
      ['IO', 'BufFileRead', 20],
      ['IO', 'DataFileRead', 15],
    ],
    plan: (_s, t, text) => {
      const since = literal(text, /created_at >= '([^']+)'/, `${day(t - DAY)} 00:00:00+00`);
      return doc(
        node('Sort', [98450.1, 98580.2], 52000, 40, { 'Sort Key': ['o.created_at'], 'Sort Method': 'external merge' }, [
          node('Hash Join', [8240.2, 94120.6], 52000, 40, { 'Parent Relationship': 'Outer', 'Join Type': 'Inner', 'Hash Cond': '(p.order_ref = (o.id)::text)' }, [
            node('Seq Scan', [0, 71233.4], 2350000, 22, { 'Parent Relationship': 'Outer', 'Relation Name': 'payments', Alias: 'p' }),
            node('Hash', [7590.2, 7590.2], 52000, 34, { 'Parent Relationship': 'Inner' }, [
              node('Index Scan', [0.43, 7590.2], 52000, 34, {
                'Parent Relationship': 'Outer',
                'Index Name': 'orders_session_id_idx',
                'Relation Name': 'orders',
                Alias: 'o',
                Filter: `(created_at >= '${since}'::timestamp with time zone)`,
              }),
            ]),
          ]),
        ]),
      );
    },
  },
  {
    key: 'cart_cleanup',
    query: 'DELETE FROM carts WHERE updated_at < now() - interval $1',
    sample: () => "DELETE FROM carts WHERE updated_at < now() - interval '7 days'",
    user: 'shop_app',
    app: 'order-worker',
    client: '10.42.3.9',
    rate: 0.0033,
    kind: 'delete',
    segments: () => [{ meanMs: 1650, rows: 2900, hit: 52000, read: 2100 }],
    waits: [CPU, ['IO', 'DataFileRead', 30], ['LWLock', 'WALWrite', 10]],
    plan: () =>
      doc(
        node('ModifyTable', [0, 9410.3], 0, 0, { Operation: 'Delete', 'Relation Name': 'carts', Alias: 'carts' }, [
          node('Seq Scan', [0, 9410.3], 2900, 6, { 'Parent Relationship': 'Outer', 'Relation Name': 'carts', Alias: 'carts', Filter: "(updated_at < (now() - '7 days'::interval))" }),
        ]),
      ),
  },
];

const REPLICA: StatementDef[] = [
  {
    key: 'product_by_id',
    query: 'SELECT id, sku, name, price_cents, stock FROM products WHERE id = $1 AND deleted_at IS NULL',
    sample: (r) => `SELECT id, sku, name, price_cents, stock FROM products WHERE id = ${r.pick(PRODUCTS)} AND deleted_at IS NULL`,
    user: 'shop_app',
    app: 'catalog',
    client: '10.42.4.21',
    rate: 31,
    kind: 'read',
    segments: () => [{ meanMs: 2.7, rows: 1, hit: 4, read: 0.02 }],
    waits: [CPU, ['IO', 'DataFileRead', 6]],
    plan: (_s, _t, text) =>
      doc(
        node('Index Scan', [0.29, 8.31], 1, 44, {
          'Index Name': 'products_pkey',
          'Relation Name': 'products',
          Alias: 'products',
          'Index Cond': `(id = ${literal(text, /id = (\d+)/, '1042')})`,
          Filter: '(deleted_at IS NULL)',
        }),
      ),
  },
  {
    key: 'featured',
    query: 'SELECT id, sku, name, price_cents FROM products WHERE featured = $1 ORDER BY rank DESC LIMIT $2',
    sample: () => 'SELECT id, sku, name, price_cents FROM products WHERE featured = true ORDER BY rank DESC LIMIT 24',
    user: 'shop_app',
    app: 'catalog',
    client: '10.42.4.21',
    rate: 7.8,
    kind: 'read',
    segments: () => [{ meanMs: 5.6, rows: 24, hit: 310, read: 0.4 }],
    waits: [CPU, ['IO', 'DataFileRead', 5]],
    plan: () =>
      doc(
        node('Limit', [1588.3, 1588.4], 24, 40, {}, [
          node('Sort', [1588.3, 1591.1], 1120, 40, { 'Parent Relationship': 'Outer', 'Sort Key': ['rank DESC'] }, [
            node('Seq Scan', [0, 1556.5], 1120, 40, { 'Parent Relationship': 'Outer', 'Relation Name': 'products', Alias: 'products', Filter: 'featured' }),
          ]),
        ]),
      ),
  },
  {
    key: 'embeddings',
    query: 'SELECT product_id, vector FROM product_embeddings WHERE product_id IN ($1, $2, $3)',
    sample: (r) => `SELECT product_id, vector FROM product_embeddings WHERE product_id IN (${r.pick(PRODUCTS)}, 2207, 3371)`,
    user: 'shop_app',
    app: 'recommendations',
    client: '10.42.5.8',
    rate: 1.3,
    kind: 'read',
    segments: () => [{ meanMs: 8.8, rows: 3, hit: 22, read: 1.6 }],
    waits: [CPU, ['IO', 'DataFileRead', 30]],
    plan: (_s, _t, text) =>
      doc(
        node('Index Scan', [0.29, 25.1], 3, 3076, {
          'Index Name': 'product_embeddings_pkey',
          'Relation Name': 'product_embeddings',
          Alias: 'product_embeddings',
          'Index Cond': `(product_id = ANY ('{${literal(text, /IN \(([^)]+)\)/, '1042, 2207, 3371').replace(/\s/g, '')}}'::bigint[]))`,
        }),
      ),
  },
  {
    key: 'login',
    query: 'SELECT id, password_hash, mfa_enabled FROM users WHERE email = $1 AND disabled_at IS NULL',
    sample: () => 'SELECT id, password_hash, mfa_enabled FROM users WHERE email = $1 AND disabled_at IS NULL',
    user: 'shop_app',
    app: 'web-frontend',
    client: '10.42.6.2',
    rate: 2.6,
    kind: 'read',
    segments: () => [{ meanMs: 2.2, rows: 1, hit: 5, read: 0.05 }],
    waits: [CPU],
  },
];

const statementsOf = (role: SyntheticRole) => (role === 'primary' ? PRIMARY : REPLICA);

/** The statements of the simulated servers, for tests and the demo (signature → normalized text). */
export function syntheticStatements(role: SyntheticRole): Array<{ key: string; query: string; signature: string; app: string }> {
  return statementsOf(role).map((d) => ({ key: d.key, query: d.query, signature: querySignature(d.query), app: d.app }));
}

// ---------------------------------------------------------------------------- tables

interface TableDef {
  table: string;
  rows: number;
  bytes: number;
  columns: Array<[string, string, boolean]>;
  /** Primary-only stats; the replica keeps its own scan counters below. */
  seqPerHour: number;
  replicaSeqPerHour?: number;
  idxPerHour: number;
  deadPct: number;
  vacuumAgo: number;
}

const TABLES: TableDef[] = [
  {
    table: 'orders',
    rows: 2_410_000,
    bytes: 1_930_000_000,
    columns: [
      ['id', 'uuid', false],
      ['session_id', 'text', false],
      ['customer_id', 'bigint', true],
      ['total_cents', 'integer', false],
      ['status', 'text', false],
      ['coupon_code', 'text', true],
      ['created_at', 'timestamp with time zone', false],
      ['updated_at', 'timestamp with time zone', false],
    ],
    seqPerHour: 0.4,
    idxPerHour: 49_000,
    deadPct: 0.016,
    vacuumAgo: 5 * HOUR,
  },
  {
    table: 'payments',
    rows: 2_350_000,
    bytes: 1_120_000_000,
    columns: [
      ['id', 'bigint', false],
      ['order_ref', 'text', false],
      ['amount_cents', 'integer', false],
      ['currency', 'text', false],
      ['status', 'text', false],
      ['processor_ref', 'text', true],
      ['created_at', 'timestamp with time zone', false],
    ],
    seqPerHour: 180,
    idxPerHour: 16_000,
    deadPct: 0.005,
    vacuumAgo: 9 * HOUR,
  },
  {
    table: 'inventory',
    rows: 48_200,
    bytes: 19_800_000,
    columns: [
      ['product_id', 'bigint', false],
      ['available', 'integer', false],
      ['reserved', 'integer', false],
      ['updated_at', 'timestamp with time zone', false],
    ],
    seqPerHour: 2,
    idxPerHour: 62_000,
    deadPct: 0.46,
    vacuumAgo: 3 * DAY + 4 * HOUR,
  },
  {
    table: 'carts',
    rows: 381_000,
    bytes: 162_000_000,
    columns: [
      ['id', 'bigint', false],
      ['session_id', 'text', false],
      ['customer_id', 'bigint', true],
      ['legacy_token', 'text', true],
      ['updated_at', 'timestamp with time zone', false],
    ],
    seqPerHour: 12,
    idxPerHour: 19_000,
    deadPct: 0.04,
    vacuumAgo: 14 * HOUR,
  },
  {
    table: 'cart_items',
    rows: 1_104_000,
    bytes: 98_000_000,
    columns: [
      ['id', 'bigint', false],
      ['cart_id', 'bigint', false],
      ['product_id', 'bigint', false],
      ['quantity', 'integer', false],
    ],
    seqPerHour: 0,
    idxPerHour: 19_000,
    deadPct: 0.03,
    vacuumAgo: 20 * HOUR,
  },
  {
    table: 'payment_methods',
    rows: 212_000,
    bytes: 41_000_000,
    columns: [
      ['id', 'bigint', false],
      ['customer_id', 'bigint', false],
      ['token', 'text', false],
      ['brand', 'text', false],
      ['is_default', 'boolean', false],
    ],
    seqPerHour: 0,
    idxPerHour: 16_000,
    deadPct: 0.01,
    vacuumAgo: 2 * DAY,
  },
  {
    table: 'products',
    rows: 48_200,
    bytes: 26_000_000,
    columns: [
      ['id', 'bigint', false],
      ['sku', 'text', false],
      ['name', 'text', false],
      ['price_cents', 'integer', false],
      ['stock', 'integer', false],
      ['featured', 'boolean', false],
      ['rank', 'integer', false],
      ['deleted_at', 'timestamp with time zone', true],
      ['discount_pct', 'numeric', true],
    ],
    seqPerHour: 4,
    replicaSeqPerHour: 28_000,
    idxPerHour: 45_000,
    deadPct: 0.02,
    vacuumAgo: 26 * HOUR,
  },
  {
    table: 'users',
    rows: 890_000,
    bytes: 310_000_000,
    columns: [
      ['id', 'bigint', false],
      ['email', 'text', false],
      ['password_hash', 'text', false],
      ['mfa_enabled', 'boolean', false],
      ['disabled_at', 'timestamp with time zone', true],
      ['created_at', 'timestamp with time zone', false],
    ],
    seqPerHour: 0,
    idxPerHour: 9_400,
    deadPct: 0.01,
    vacuumAgo: 2 * DAY,
  },
  {
    table: 'ledger_entries',
    rows: 7_120_000,
    bytes: 2_210_000_000,
    columns: [
      ['id', 'bigint', false],
      ['payment_id', 'bigint', false],
      ['account', 'text', false],
      ['amount_cents', 'bigint', false],
      ['posted_at', 'timestamp with time zone', false],
    ],
    seqPerHour: 0,
    idxPerHour: 16_000,
    deadPct: 0.002,
    vacuumAgo: 1 * DAY,
  },
  {
    table: 'product_embeddings',
    rows: 48_200,
    bytes: 610_000_000,
    columns: [
      ['product_id', 'bigint', false],
      ['vector', 'USER-DEFINED', false],
    ],
    seqPerHour: 0,
    idxPerHour: 0,
    deadPct: 0,
    vacuumAgo: 6 * DAY,
  },
];

interface IndexDef {
  table: string;
  index: string;
  columns: string[];
  unique?: boolean;
  primary?: boolean;
  bytes: number;
  /** Fraction of the table's index scans that use this index. */
  share: number;
  /** Dropped by checkout 2.15.0's migration. */
  droppedAtDeploy?: boolean;
}

const INDEXES: IndexDef[] = [
  { table: 'orders', index: 'orders_pkey', columns: ['id'], unique: true, primary: true, bytes: 96_000_000, share: 0.62 },
  { table: 'orders', index: 'orders_session_id_idx', columns: ['session_id'], bytes: 88_000_000, share: 0.36 },
  { table: 'orders', index: 'orders_created_at_idx', columns: ['created_at'], bytes: 54_000_000, share: 0.02, droppedAtDeploy: true },
  { table: 'payments', index: 'payments_pkey', columns: ['id'], unique: true, primary: true, bytes: 52_000_000, share: 0.2 },
  { table: 'payments', index: 'payments_order_ref_idx', columns: ['order_ref'], bytes: 81_000_000, share: 0.5 },
  { table: 'payments', index: 'payments_order_ref_status_idx', columns: ['order_ref', 'status'], bytes: 97_000_000, share: 0.3 },
  { table: 'inventory', index: 'inventory_pkey', columns: ['product_id'], unique: true, primary: true, bytes: 1_100_000, share: 1 },
  { table: 'carts', index: 'carts_pkey', columns: ['id'], unique: true, primary: true, bytes: 8_600_000, share: 0.4 },
  { table: 'carts', index: 'carts_session_id_idx', columns: ['session_id'], bytes: 14_200_000, share: 0.6 },
  { table: 'carts', index: 'carts_legacy_token_idx', columns: ['legacy_token'], bytes: 67_000_000, share: 0 },
  { table: 'cart_items', index: 'cart_items_pkey', columns: ['id'], unique: true, primary: true, bytes: 24_800_000, share: 0.1 },
  { table: 'cart_items', index: 'cart_items_cart_id_idx', columns: ['cart_id'], bytes: 24_800_000, share: 0.9 },
  { table: 'payment_methods', index: 'payment_methods_pkey', columns: ['id'], unique: true, primary: true, bytes: 4_800_000, share: 0.05 },
  { table: 'payment_methods', index: 'payment_methods_customer_id_idx', columns: ['customer_id'], bytes: 4_800_000, share: 0.95 },
  { table: 'products', index: 'products_pkey', columns: ['id'], unique: true, primary: true, bytes: 1_100_000, share: 0.97 },
  { table: 'products', index: 'products_sku_key', columns: ['sku'], unique: true, bytes: 1_900_000, share: 0.03 },
  { table: 'users', index: 'users_pkey', columns: ['id'], unique: true, primary: true, bytes: 20_000_000, share: 0.3 },
  { table: 'users', index: 'users_email_key', columns: ['email'], unique: true, bytes: 41_000_000, share: 0.7 },
  { table: 'ledger_entries', index: 'ledger_entries_pkey', columns: ['id'], unique: true, primary: true, bytes: 160_000_000, share: 0.1 },
  { table: 'ledger_entries', index: 'ledger_entries_payment_id_idx', columns: ['payment_id'], bytes: 160_000_000, share: 0.9 },
  { table: 'product_embeddings', index: 'product_embeddings_pkey', columns: ['product_id'], unique: true, primary: true, bytes: 1_100_000, share: 1 },
];

// ---------------------------------------------------------------------------- the simulator

const COUNTERS = 6; // calls, ms, rows, hit, read, temp
const DIURNAL = (t: number) => 1 + 0.22 * Math.sin((2 * Math.PI * (t % DAY)) / DAY - 1.9);

class Series {
  /** Prefix sums per counter, one entry per minute since `origin` (exclusive end). */
  private sums: Float64Array[] = Array.from({ length: COUNTERS }, () => new Float64Array(0));
  private filled = 0;

  constructor(
    private def: StatementDef,
    private role: SyntheticRole,
    private segments: Segment[],
    private origin: number,
  ) {}

  /** Rates in minute m: [calls, ms, rows, hit, read, temp]. */
  minute(m: number): number[] {
    const t = m * MIN + 30 * SEC;
    const seg = this.segments.find((s) => (s.from === undefined || t >= s.from) && (s.to === undefined || t < s.to));
    if (!seg) return [0, 0, 0, 0, 0, 0];
    const key = `${this.role}:${this.def.key}:${m}`;
    const rate = this.def.rate * (seg.mult ?? 1) * DIURNAL(t) * (1 + 0.12 * signed(`r:${key}`));
    const calls = rate * 60;
    const spike = unit(`s:${key}`) > 0.985 ? 2.6 : 1;
    const mean = seg.meanMs * (1 + 0.16 * signed(`m:${key}`)) * spike;
    return [calls, calls * mean, calls * seg.rows, calls * seg.hit, calls * seg.read * (spike > 1 ? 4 : 1), calls * (seg.temp ?? 0)];
  }

  private ensure(minute: number): void {
    const need = minute - Math.floor(this.origin / MIN) + 1;
    if (need <= this.filled) return;
    const size = Math.max(need, this.filled * 2, 64);
    for (let c = 0; c < COUNTERS; c++) {
      const next = new Float64Array(size + 1);
      next.set(this.sums[c]!.subarray(0, this.filled + 1));
      this.sums[c] = next;
    }
    const base = Math.floor(this.origin / MIN);
    for (let i = this.filled; i < need; i++) {
      const v = this.minute(base + i);
      for (let c = 0; c < COUNTERS; c++) this.sums[c]![i + 1] = this.sums[c]![i]! + v[c]!;
    }
    this.filled = need;
  }

  /** Cumulative counters at time t. */
  at(t: number): number[] {
    const base = Math.floor(this.origin / MIN);
    const m = Math.floor(t / MIN);
    if (m < base) return [0, 0, 0, 0, 0, 0];
    this.ensure(m);
    const i = m - base;
    const frac = (t - m * MIN) / MIN;
    const cur = this.minute(m);
    return this.sums.map((s, c) => s[i]! + cur[c]! * frac);
  }

  /** Current per-second rate and mean latency. */
  now(t: number): { rate: number; meanMs: number } {
    const v = this.minute(Math.floor(t / MIN));
    return { rate: v[0]! / 60, meanMs: v[0]! > 0 ? v[1]! / v[0]! : 0 };
  }
}

export class SyntheticSource implements DbmSource {
  /** Overridable clock (the backfill walks it through the past). */
  clock: () => number = () => Date.now();
  private series: Series[];
  private story: SyntheticStory;
  private defs: StatementDef[];
  private origin: number;

  constructor(
    readonly role: SyntheticRole,
    anchor: number,
    private hostname = role === 'primary' ? 'pg-primary.shop.internal' : 'pg-replica.shop.internal',
  ) {
    this.story = syntheticStory(anchor);
    this.defs = statementsOf(role);
    this.origin = anchor - 2 * DAY;
    this.series = this.defs.map((d) => new Series(d, role, d.segments(this.story), this.origin));
  }

  private ids(def: StatementDef) {
    return { queryid: String(BigInt(h32(`q:${def.query}`)) * 2654435761n), userid: def.user === 'analytics' ? '16412' : '16390', dbid: '16401' };
  }

  async info(): Promise<DbmServerInfo> {
    const primary = this.role === 'primary';
    return {
      version: '16.4',
      versionNum: 160004,
      maxConnections: primary ? 200 : 100,
      reservedConnections: 3,
      isReplica: !primary,
      startedAt: this.story.anchor - 23 * DAY - 6 * HOUR,
      database: 'shop',
      user: 'opsvorn',
      databases: ['postgres', 'shop'],
      extensions: ['pg_stat_statements', 'pgcrypto', 'plpgsql', 'vector'],
      statementsEnabled: true,
      statementsError: null,
      explainFunction: true,
      monitorRole: true,
      settings: {
        shared_preload_libraries: 'pg_stat_statements',
        track_io_timing: 'on',
        track_activity_query_size: '4096',
        compute_query_id: 'on',
        'pg_stat_statements.track': 'top',
        'pg_stat_statements.max': '5000',
        shared_buffers: primary ? '1048576' : '524288',
        work_mem: '4096',
        idle_in_transaction_session_timeout: '0',
        max_connections: primary ? '200' : '100',
        autovacuum: 'on',
      },
    };
  }

  async statements(): Promise<RawStatement[]> {
    const t = this.clock();
    return this.defs.map((def, i) => {
      const [calls, ms, rows, hit, read, temp] = this.series[i]!.at(t) as [number, number, number, number, number, number];
      return {
        ...this.ids(def),
        user: def.user,
        database: 'shop',
        query: def.query,
        calls: Math.floor(calls),
        totalMs: ms,
        rows: Math.floor(rows),
        sharedHit: Math.floor(hit),
        sharedRead: Math.floor(read),
        tempBlks: Math.floor(temp),
        blkReadMs: read * 0.11,
      };
    });
  }

  private inOutage(t: number) {
    return t >= this.story.outageStart && t < this.story.outageEnd;
  }

  /** Client connections: the primary climbs towards its limit while checkout waits on payments. */
  private connections(t: number): number {
    const wiggle = 6 * signed(`c:${this.role}:${Math.floor(t / (20 * SEC))}`);
    if (this.role === 'replica') return Math.round(58 * DIURNAL(t) + wiggle);
    let n = 116 * DIURNAL(t) + wiggle;
    if (t >= this.story.outageStart) {
      const ramp = t < this.story.outageEnd ? Math.min(1, (t - this.story.outageStart) / (12 * MIN)) : Math.max(0, 1 - (t - this.story.outageEnd) / (10 * MIN));
      n += 54 * ramp;
    }
    return Math.max(4, Math.min(191, Math.round(n)));
  }

  async activity(): Promise<RawActivity> {
    const t = this.clock();
    const slot = Math.floor(t / (10 * SEC));
    const r = new Rng(h32(`a:${this.role}:${slot}`));
    const sessions: RawSession[] = [];
    let pidSeq = 0;
    const used = new Set<number>();
    const pidFor = (key: string) => {
      let pid = 2000 + (h32(`pid:${this.role}:${key}`) % 28000);
      while (used.has(pid)) pid = 2000 + ((pid - 2000 + 7919) % 28000);
      used.add(pid);
      return pid;
    };
    this.defs.forEach((def, i) => {
      const { rate, meanMs } = this.series[i]!.now(t);
      if (!rate) return;
      const n = Math.min(6, r.poisson(rate * (meanMs / 1000)));
      for (let k = 0; k < n; k++) {
        const total = def.waits.reduce((s, w) => s + w[2], 0);
        let pick = r.next() * total;
        const wait = def.waits.find((w) => (pick -= w[2]) < 0) ?? CPU;
        const age = Math.min(meanMs * (0.2 + r.next() * 2.5), 120 * SEC);
        sessions.push(this.session(pidFor(`${slot}:${pidSeq++}`), def, def.sample(r, t), 'active', wait[0], wait[1], t - age, t - age - r.next() * 40, []));
      }
    });
    if (this.role === 'primary') {
      this.lockBurst(t, sessions);
      if (this.inOutage(t)) {
        const def = this.defs.find((d) => d.key === 'payments_insert')!;
        const open = 2 + (h32(`iit:${Math.floor(t / (30 * SEC))}`) % 5);
        for (let k = 0; k < open; k++) {
          const started = t - (4 + unit(`iit:${slot}:${k}`) * 26) * SEC;
          const s = this.session(pidFor(`iit:${Math.floor(t / (30 * SEC))}:${k}`), def, def.sample(r, t), 'idle in transaction', 'Client', 'ClientRead', started + 40, started, []);
          s.stateChange = started + 60;
          sessions.push(s);
        }
      }
    }
    return { now: t, connections: this.connections(t), sessions };
  }

  private session(pid: number, def: StatementDef, query: string, state: string, waitType: string | null, waitEvent: string | null, queryStart: number, xactStart: number, blockedBy: number[]): RawSession {
    return {
      pid,
      state,
      waitEventType: waitType,
      waitEvent,
      queryStart,
      xactStart,
      stateChange: queryStart,
      query,
      queryId: this.ids(def).queryid,
      application: def.app,
      client: def.client,
      user: def.user,
      database: 'shop',
      blockedBy,
      backendType: 'client backend',
    };
  }

  /** Lock queues on hot inventory rows after checkout 2.15.0: frequent and deep during the outage. */
  private lockBurst(t: number, out: RawSession[]): void {
    if (t < this.story.checkoutDeploy) return;
    const slot = Math.floor(t / (5 * MIN));
    const outage = this.inOutage(t);
    const h = h32(`burst:${slot}`);
    if (h % 100 >= (outage ? 90 : 35)) return;
    const start = slot * 5 * MIN + ((h >>> 8) % 150) * SEC;
    const dur = (outage ? 100 + ((h >>> 16) % 140) : 35 + ((h >>> 16) % 70)) * SEC;
    if (t < start || t >= start + dur) return;
    const def = this.defs.find((d) => d.key === 'inventory_lock')!;
    const product = PRODUCTS[h % PRODUCTS.length]!;
    const text = `SELECT available FROM inventory WHERE product_id = ${product} FOR UPDATE`;
    // The holder locked the row, then went idle in its transaction while checkout called payments.
    const holder = 30000 + ((h >>> 3) % 600) * 16;
    const held = this.session(holder, def, text, 'idle in transaction', 'Client', 'ClientRead', start - 1500, start - 2400, []);
    held.stateChange = start;
    out.push(held);
    // The first waiter queues on the holder's transaction and takes the tuple lock; later ones queue behind it.
    const depth = outage ? 4 + ((h >>> 4) % 8) : 1 + ((h >>> 4) % 3);
    const visible = Math.max(1, Math.ceil(depth * Math.min(1, (t - start) / (dur * 0.5))));
    for (let j = 0; j < visible; j++) {
      const queued = start + (j * dur * 0.4) / depth;
      const blocker = j === 0 ? holder : holder + 1;
      out.push(this.session(holder + 1 + j, def, text, 'active', 'Lock', j === 0 ? 'transactionid' : 'tuple', queued, queued - 300, [blocker]));
    }
  }

  private dbCounters(t: number) {
    const totals = { calls: 0, rows: 0, hit: 0, read: 0, temp: 0, inserted: 0, updated: 0, deleted: 0 };
    this.defs.forEach((def, i) => {
      const [calls, , rows, hit, read, temp] = this.series[i]!.at(t) as number[];
      totals.calls += calls!;
      totals.rows += rows!;
      totals.hit += hit!;
      totals.read += read!;
      totals.temp += temp!;
      if (def.kind === 'insert') totals.inserted += rows!;
      if (def.kind === 'update') totals.updated += rows!;
      if (def.kind === 'delete') totals.deleted += rows!;
    });
    return totals;
  }

  async databaseStats(): Promise<RawDatabaseStats[]> {
    const t = this.clock();
    const c = this.dbCounters(t);
    const deadlocks = t > this.story.checkoutDeploy ? Math.floor((t - this.story.checkoutDeploy) / (13 * MIN)) + (this.inOutage(t) ? Math.floor((t - this.story.outageStart) / (4 * MIN)) : 0) : 0;
    const uptime = t - this.origin;
    return [
      {
        database: 'shop',
        xactCommit: Math.floor(c.calls * 0.94 + 41_000_000),
        xactRollback: Math.floor(c.calls * 0.004 + 92_000) + deadlocks,
        blksRead: Math.floor(c.read + 3_100_000),
        blksHit: Math.floor(c.hit + 880_000_000),
        tupReturned: Math.floor(c.rows * 3.4 + 9_000_000_000),
        tupFetched: Math.floor(c.rows + 2_600_000_000),
        tupInserted: Math.floor(c.inserted + 14_000_000),
        tupUpdated: Math.floor(c.updated + 31_000_000),
        tupDeleted: Math.floor(c.deleted + 2_200_000),
        deadlocks: this.role === 'primary' ? deadlocks + 17 : 0,
        tempBytes: Math.floor(c.temp * 8192 + 81_000_000_000),
        backends: this.connections(t),
        sizeBytes: Math.floor(38_600_000_000 + uptime * 0.9),
        xidAge: this.role === 'primary' ? Math.floor(612_000_000 + uptime * 0.0011) : Math.floor(612_000_000 + uptime * 0.0011),
      },
      {
        database: 'postgres',
        xactCommit: 120_400 + Math.floor(uptime / 15_000),
        xactRollback: 12,
        blksRead: 1900,
        blksHit: 2_400_000 + Math.floor(uptime / 900),
        tupReturned: 5_000_000,
        tupFetched: 410_000,
        tupInserted: 0,
        tupUpdated: 0,
        tupDeleted: 0,
        deadlocks: 0,
        tempBytes: 0,
        backends: 1,
        sizeBytes: 7_800_000,
        xidAge: 610_000_000,
      },
    ];
  }

  async replication(): Promise<RawReplication> {
    const t = this.clock();
    if (this.role === 'replica') return { isReplica: true, lagMs: Math.round(35 + 40 * unit(`lag:${Math.floor(t / (10 * SEC))}`)), replicas: [] };
    return {
      isReplica: false,
      lagMs: null,
      replicas: [{ name: 'pg-replica-1', client: '10.42.0.12', state: 'streaming', lagMs: Math.round(35 + 40 * unit(`lag:${Math.floor(t / (10 * SEC))}`)) }],
    };
  }

  async tables(database: string): Promise<RawTableStats[]> {
    if (database !== 'shop') return [];
    const t = this.clock();
    const hours = (t - this.origin) / HOUR + 240;
    const afterDeploy = Math.max(0, (t - this.story.checkoutDeploy) / HOUR);
    return TABLES.map((d) => {
      const replica = this.role === 'replica';
      let seq = replica ? (d.replicaSeqPerHour ?? 0) * hours : d.seqPerHour * hours;
      // Without orders_created_at_idx every revenue report reads the whole table.
      if (!replica && d.table === 'orders') seq += 760 * afterDeploy;
      return {
        database,
        schema: 'public',
        table: d.table,
        seqScan: Math.floor(seq),
        seqTupRead: Math.floor(seq * d.rows),
        idxScan: Math.floor(d.idxPerHour * hours * (replica ? 0.4 : 1)),
        liveTup: d.rows,
        deadTup: replica ? 0 : Math.floor((d.rows * d.deadPct) / (1 - d.deadPct)),
        sizeBytes: d.bytes,
        lastVacuum: replica ? null : t - d.vacuumAgo,
        columns: d.columns.map((c) => c[0]),
      };
    });
  }

  async indexes(database: string): Promise<RawIndexStats[]> {
    if (database !== 'shop') return [];
    const t = this.clock();
    const hours = (t - this.origin) / HOUR + 240;
    const replica = this.role === 'replica';
    return INDEXES.filter((d) => !(d.droppedAtDeploy && t >= this.story.checkoutDeploy)).map((d) => {
      const table = TABLES.find((x) => x.table === d.table)!;
      return {
        database,
        schema: 'public',
        table: d.table,
        index: d.index,
        idxScan: Math.floor(table.idxPerHour * hours * d.share * (replica ? 0.4 : 1)),
        sizeBytes: d.bytes,
        unique: d.unique === true,
        primary: d.primary === true,
        partial: false,
        expression: false,
        columns: d.columns,
        definition: `CREATE ${d.unique ? 'UNIQUE ' : ''}INDEX ${d.index} ON public.${d.table} USING btree (${d.columns.join(', ')})`,
      };
    });
  }

  async explain(statement: string): Promise<unknown> {
    const signature = querySignature(statement);
    const def = this.defs.find((d) => querySignature(d.query) === signature);
    if (!def?.plan) throw new Error('relation does not exist');
    return def.plan(this.story, this.clock(), statement);
  }

  async listTables(database: string): Promise<DbmTableInfo[]> {
    if (database !== 'shop') return [];
    return Promise.all(TABLES.map(async (d) => ({ database, schema: 'public', table: d.table, rows: d.rows, bytes: d.bytes, columns: await this.columns(database, 'public', d.table) })));
  }

  async columns(database: string, schema: string, table: string): Promise<DbmColumn[]> {
    const d = TABLES.find((x) => x.table === table);
    if (database !== 'shop' || schema !== 'public' || !d) throw new Error(`relation "${schema}.${table}" does not exist`);
    // checkout 2.15.0 added products.discount_pct.
    const cols = d.columns.filter((c) => !(table === 'products' && c[0] === 'discount_pct' && this.clock() < this.story.checkoutDeploy));
    return cols.map(([name, type, nullable]) => ({ name, type, nullable }));
  }

  async newest(database: string, schema: string, table: string, column: string): Promise<number | null> {
    const cols = await this.columns(database, schema, table);
    if (!cols.some((c) => c.name === column)) throw new Error(`column "${column}" does not exist`);
    const t = this.clock();
    // The ledger is fed from captured payments: it stops while Stripe is down.
    if (table === 'ledger_entries' && this.inOutage(t)) return this.story.outageStart - 40 * SEC;
    const gap = table === 'orders' || table === 'payments' ? 2 + unit(`n:${table}:${Math.floor(t / (10 * SEC))}`) * 18 : 30 + unit(`n:${table}:${Math.floor(t / MIN)}`) * 240;
    return t - gap * SEC;
  }

  /** Inserts per window from the statement counters; whole tables from their row estimates. */
  async rowCount(database: string, schema: string, table: string, opts: CountOptions): Promise<number> {
    const cols = await this.columns(database, schema, table);
    const t = this.clock();
    if (opts.windowColumn && opts.windowMinutes) {
      if (!cols.some((c) => c.name === opts.windowColumn)) throw new Error(`column "${opts.windowColumn}" does not exist`);
      const key = table === 'orders' ? 'orders_insert' : table === 'payments' ? 'payments_insert' : null;
      const i = this.defs.findIndex((d) => d.key === key);
      if (i < 0) return Math.round(((TABLES.find((d) => d.table === table)?.rows ?? 0) / (180 * 24 * 60)) * opts.windowMinutes);
      const series = this.series[i]!;
      return Math.max(0, Math.round(series.at(t)[0]! - series.at(t - opts.windowMinutes * MIN)[0]!));
    }
    const d = TABLES.find((x) => x.table === table)!;
    return Math.round(d.rows + ((t - this.story.anchor) / SEC) * (table === 'orders' || table === 'payments' ? 4.4 : 0.2));
  }

  async nullCount(database: string, schema: string, table: string, column: string, opts: CountOptions): Promise<{ total: number; nulls: number }> {
    const cols = await this.columns(database, schema, table);
    const col = cols.find((c) => c.name === column);
    if (!col) throw new Error(`column "${column}" does not exist`);
    const total = await this.rowCount(database, schema, table, opts);
    if (!col.nullable) return { total, nulls: 0 };
    const t = this.clock();
    const share =
      table === 'payments' && column === 'processor_ref'
        ? this.inOutage(t)
          ? 0.31
          : 0.002
        : table === 'orders' && column === 'coupon_code'
          ? 0.83
          : table === 'carts' && column === 'legacy_token'
            ? 0.97
            : 0.01;
    return { total, nulls: Math.round(total * share) };
  }

  async close(): Promise<void> {}

  get host(): string {
    return this.hostname;
  }
}
