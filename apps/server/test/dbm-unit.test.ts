// Pure Database Monitoring helpers: statement signatures, plans, anomaly bands, blocking trees,
// the index advisor's parser and monitor config.
import { describe, expect, it } from 'vitest';
import { anomalyBand, canonicalSql, explainable, hottestNode, parsePlan, planShapeHash, querySignature, waitGroupOf, type DbmSample } from '../src/shared/dbm';
import { obfuscatePlan } from '../src/telemetry/dbm/collect';
import { fmtMinutes, normalizeMonitorConfig } from '../src/telemetry/dbm/monitors';
import { blockingTrees } from '../src/telemetry/dbm/read';
import { indexCandidate, parseQuery } from '../src/telemetry/dbm/recommend';
import { parseConnectionString, withDatabase } from '../src/telemetry/dbm/source';

describe('statement signatures', () => {
  it('match across pg_stat_statements, literal and obfuscated forms', () => {
    const forms = [
      'SELECT id, total FROM orders WHERE customer_id = $1 AND status IN ($2, $3) LIMIT $4',
      "select id,  total from orders where customer_id = 42 and status in ('paid', 'shipped', 'refunded') limit 20;",
      'SELECT id, total FROM orders /* app */ WHERE customer_id = ? AND status IN (?) LIMIT ?',
      'SELECT id, total\n  FROM orders -- hot path\n WHERE customer_id = -7 AND status IN ($1) LIMIT 5',
    ];
    const sigs = new Set(forms.map(querySignature));
    expect(sigs.size).toBe(1);
    expect([...sigs][0]).toMatch(/^[0-9a-f]{16}$/);
    expect(canonicalSql(forms[1]!)).toBe('select id , total from orders where customer_id = ? and status in ( ? ) limit ?');
  });

  it('tell different statements apart', () => {
    expect(querySignature('SELECT * FROM orders WHERE id = 1')).not.toBe(querySignature('SELECT * FROM payments WHERE id = 1'));
    expect(querySignature('SELECT * FROM t WHERE a IS NULL')).not.toBe(querySignature('SELECT * FROM t WHERE a IS NOT NULL'));
    expect(querySignature('SELECT * FROM "Orders"')).not.toBe(querySignature('SELECT * FROM orders'));
  });

  it('collapse multi-row VALUES lists', () => {
    expect(querySignature("INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y'), (3, 'z')")).toBe(querySignature('INSERT INTO t (a, b) VALUES ($1, $2)'));
  });

  it('only explain single statements with every value present', () => {
    expect(explainable("SELECT * FROM orders WHERE id = 5")).toBe(true);
    expect(explainable('WITH x AS (SELECT 1) SELECT * FROM x')).toBe(true);
    expect(explainable('SELECT * FROM orders WHERE id = $1')).toBe(false);
    expect(explainable('SELECT * FROM orders WHERE id = $1', { generic: true })).toBe(true);
    expect(explainable('SELECT * FROM orders WHERE id = ?', { generic: true })).toBe(false);
    expect(explainable('SELECT 1; DROP TABLE orders')).toBe(false);
    expect(explainable('VACUUM orders')).toBe(false);
    expect(explainable('SELECT 1;')).toBe(true);
  });

  it('group wait events like the activity view', () => {
    expect(waitGroupOf('active', null)).toBe('CPU');
    expect(waitGroupOf('active', 'Lock')).toBe('Lock');
    expect(waitGroupOf('idle in transaction', 'Client')).toBe('Idle in transaction');
    expect(waitGroupOf('active', 'SomethingNew')).toBe('CPU');
  });
});

describe('connection strings', () => {
  it('parse URLs and socket parameters without keeping the password', () => {
    const p = parseConnectionString('postgres://opsvorn:s3cret@db.internal:6432/shop?sslmode=require');
    expect(p).toMatchObject({ host: 'db.internal', port: 6432, database: 'shop', username: 'opsvorn' });
    expect(JSON.stringify(p)).not.toContain('s3cret');
    const sock = parseConnectionString('postgres:///shop?host=/var/run/postgresql&port=5433&user=monitor');
    expect(sock).toMatchObject({ host: '/var/run/postgresql', port: 5433, database: 'shop', username: 'monitor' });
    expect(() => parseConnectionString('mysql://x@y/z')).toThrow();
    expect(withDatabase('postgres://u:p@h:5432/shop?sslmode=require', 'billing')).toBe('postgres://u:p@h:5432/billing?sslmode=require');
  });
});

const plan = (scan: 'Seq Scan' | 'Index Scan', cost: number) => [
  {
    Plan: {
      'Node Type': 'Limit',
      'Startup Cost': 0.42,
      'Total Cost': cost + 1,
      'Plan Rows': 20,
      'Plan Width': 64,
      Plans: [
        {
          'Node Type': scan,
          'Parent Relationship': 'Outer',
          'Relation Name': 'orders',
          Alias: 'o',
          ...(scan === 'Index Scan' ? { 'Index Name': 'orders_status_created_idx', 'Index Cond': "(status = 'failed'::text)" } : { Filter: "(status = 'failed'::text)" }),
          'Startup Cost': 0,
          'Total Cost': cost,
          'Plan Rows': 1200,
          'Plan Width': 64,
        },
      ],
    },
  },
];

describe('plans', () => {
  it('parse EXPLAIN JSON into a costed tree', () => {
    const root = parsePlan(JSON.stringify(plan('Seq Scan', 18_000)))!;
    expect(root.type).toBe('Limit');
    expect(root.children).toHaveLength(1);
    expect(root.selfCost).toBe(1);
    const hot = hottestNode(root);
    expect(hot).toMatchObject({ type: 'Seq Scan', relation: 'orders', alias: 'o', selfCost: 18_000 });
    expect(hot.details).toEqual(["Filter: (status = 'failed'::text)"]);
    expect(parsePlan('not json')).toBeNull();
  });

  it('hash plan shapes, ignoring costs', () => {
    const a = planShapeHash(parsePlan(plan('Seq Scan', 100))!);
    expect(planShapeHash(parsePlan(plan('Seq Scan', 99_000))!)).toBe(a);
    expect(planShapeHash(parsePlan(plan('Index Scan', 100))!)).not.toBe(a);
  });

  it('strip literal values from stored plans', () => {
    const clean = JSON.stringify(obfuscatePlan(plan('Index Scan', 10)));
    expect(clean).not.toContain('failed');
    expect(clean).toContain('orders_status_created_idx');
  });
});

describe('anomaly bands', () => {
  it('need enough history', () => {
    expect(anomalyBand([1, 2, 3])).toBeNull();
  });

  it('bound a steady series and widen with sensitivity', () => {
    const history = [1000, 1010, 990, 1005, 995, 1002, 998, 1001];
    const band = anomalyBand(history)!;
    expect(band.median).toBe(1000.5);
    expect(band.low).toBeLessThan(990);
    expect(band.high).toBeGreaterThan(1010);
    expect(band.high).toBeLessThan(1100);
    const wide = anomalyBand(history, 6)!;
    expect(wide.high - wide.low).toBeGreaterThan(band.high - band.low);
  });

  it('never collapse to zero width or go negative', () => {
    const flat = anomalyBand([500, 500, 500, 500, 500, 500])!;
    expect(flat.high).toBeGreaterThan(500);
    expect(flat.low).toBeLessThan(500);
    expect(anomalyBand([0, 0, 0, 0, 0, 0, 0])!.low).toBe(0);
  });
});

function session(pid: number, blockedBy: number[] = [], extra: Partial<DbmSample> = {}): DbmSample {
  return {
    id: `s${pid}`,
    instanceId: 'i1',
    ts: 0,
    pid,
    state: 'active',
    waitEventType: blockedBy.length ? 'Lock' : null,
    waitEvent: blockedBy.length ? 'transactionid' : null,
    waitGroup: blockedBy.length ? 'Lock' : 'CPU',
    durationMs: 1000,
    xactMs: 1000,
    query: 'UPDATE inventory SET qty = qty - ? WHERE sku = ?',
    signature: null,
    truncated: false,
    application: null,
    client: null,
    user: 'app',
    database: 'shop',
    blockedBy,
    backendType: 'client backend',
    ...extra,
  };
}

describe('blocking trees', () => {
  it('nest chains under the root blocker and count everyone waiting', () => {
    const trees = blockingTrees([
      session(10, [], { state: 'idle in transaction', xactMs: 90_000 }),
      session(11, [10]),
      session(12, [11]),
      session(13, [10]),
      session(20, [21]),
      session(21),
      session(30),
    ]);
    expect(trees.map((t) => [t.session.pid, t.totalBlocked])).toEqual([
      [10, 3],
      [21, 1],
    ]);
    const root = trees[0]!;
    expect(root.blocked.map((b) => b.session.pid).sort()).toEqual([11, 13]);
    expect(root.blocked.find((b) => b.session.pid === 11)!.blocked[0]!.session.pid).toBe(12);
  });

  it('show blockers that were not sampled and survive deadlock cycles', () => {
    const trees = blockingTrees([session(1, [2]), session(2, [1]), session(5, [99])]);
    const pids = trees.map((t) => t.session.pid).sort((a, b) => a - b);
    expect(pids).toEqual([1, 99]);
    const ghost = trees.find((t) => t.session.pid === 99)!;
    expect(ghost.session.state).toBe('unknown');
    expect(ghost.totalBlocked).toBe(1);
    const cycle = trees.find((t) => t.session.pid === 1)!;
    expect(cycle.totalBlocked).toBe(1);
    expect(cycle.blocked[0]!.session.pid).toBe(2);
  });
});

describe('index advisor parser', () => {
  it('reads equality, range and order columns per table', () => {
    const q = parseQuery("SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = $1 AND o.created_at > now() - interval '1 day' AND c.region = $2 ORDER BY o.created_at DESC LIMIT 50")!;
    expect(q.tables.sort()).toEqual(['customers', 'orders']);
    expect(indexCandidate(q, 'orders', ['id', 'status', 'created_at', 'customer_id'])).toMatchObject({
      columns: ['status', 'created_at'],
      equality: ['status'],
      range: ['created_at'],
    });
    expect(indexCandidate(q, 'customers', ['id', 'region'])?.columns[0]).toBe('region');
    expect(indexCandidate(q, 'payments', ['id'])).toBeNull();
  });

  it('falls back to ORDER BY columns and ignores unknown columns', () => {
    const q = parseQuery('SELECT * FROM products WHERE featured = true ORDER BY rank LIMIT 24')!;
    expect(indexCandidate(q, 'products', ['id', 'featured', 'rank'])).toMatchObject({ columns: ['featured', 'rank'], order: ['rank'] });
    expect(indexCandidate(q, 'products', ['id'])).toBeNull();
    expect(parseQuery('INSERT INTO t VALUES (1)')).toBeNull();
  });
});

describe('data monitor config', () => {
  it('fills defaults per kind and drops what does not apply', () => {
    expect(normalizeMonitorConfig('freshness', { maxAgeMinutes: -5, junk: 1 })).toEqual({ maxAgeMinutes: 60 });
    expect(normalizeMonitorConfig('volume', { minRows: 10, windowColumn: 'created_at' })).toEqual({
      sensitivity: 3,
      minRows: 10,
      maxRows: null,
      estimate: false,
      windowColumn: null,
      windowMinutes: null,
    });
    expect(normalizeMonitorConfig('volume', { windowColumn: ' created_at ', windowMinutes: 60, estimate: true })).toMatchObject({
      windowColumn: 'created_at',
      windowMinutes: 60,
      estimate: false,
    });
    expect(normalizeMonitorConfig('null_rate', { maxNullPct: 0 })).toEqual({ maxNullPct: 0, windowColumn: null, windowMinutes: null });
    expect(normalizeMonitorConfig('schema', null)).toEqual({ alertOnChange: false });
  });

  it('formats ages', () => {
    expect([0.5, 12, 95, 600, 5000].map(fmtMinutes)).toEqual(['30s', '12m', '1.6h', '10h', '3 days']);
  });
});
