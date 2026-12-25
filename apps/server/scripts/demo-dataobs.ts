// Demo data for data observability (/data-observability): the Acme analytics stack. Two weeks of
// OpenLineage history from Airflow, dbt, Spark, Dagster and Flink; today's broken run (the shop team
// dropped a column that the dbt models still select); monitors that page; and a small
// Postgres-compatible warehouse for the warehouse checks and schema snapshots: an in-process PGlite
// behind a minimal wire-protocol listener on 127.0.0.1, so nothing leaves the machine.
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import type { Ctx } from '../src/engine/context';
import { dataobsCheckResults, dataobsChecks, dataobsConnections } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import { compare, type Comparator, type WarehouseCheckType } from '../src/shared/dataobs';
import { afterIngest } from '../src/telemetry/dataobs/hooks';
import { ingestOpenLineage } from '../src/telemetry/dataobs/ingest';
import { PRODUCERS, sampleRunEvents, type SampleColumnInput, type SampleDataset, type SampleRun } from '../src/telemetry/dataobs/sample';
import { checkMessage } from '../src/telemetry/dataobs/warehouse';
import type { DemoSeed } from './demo-kit';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Days of pipeline history, today included. */
const DAYS = 14;
/** The shop gets an order every 69 s; the warehouse holds the last 30 days of them. */
const ORDER_EVERY_MS = 69_000;
const ORDER_DAYS = 30;
const ORDERS = 37_500;
const CUSTOMERS = 8_000;
/** Orders with a negative amount that are not refunds: what the custom SQL check catches. */
const NEGATIVE_ORDERS = [34_012, 34_388, 34_777];
/** Warehouse check history: one run every 6 hours for 14 days. */
const CHECK_EVERY_MINUTES = 360;
const CHECK_HISTORY = 56;

const WH = 'postgres://warehouse.acme.internal:5432';
const SHOP = 'postgres://shop-db.acme.internal:5432';
const LAKE = 's3://acme-data-lake';
const LOOKER = 'looker://acme.cloud.looker.com';
const KAFKA = 'kafka://kafka.acme.internal:9092';
const SCHEMAS = ['raw', 'staging', 'analytics', 'finance', 'marketing'];
const JOB_NAMESPACES = { airflow: 'acme-airflow', dbt: 'acme-dbt', spark: 'acme-spark', dagster: 'acme-dagster', flink: 'acme-flink' } as const;
type Engine = keyof typeof JOB_NAMESPACES;
const ENGINES: Record<Engine, { name: string; version: string; adapter: string }> = {
  airflow: { name: 'Airflow', version: '2.10.4', adapter: '1.14.0' },
  dbt: { name: 'dbt', version: '1.8.9', adapter: '1.24.2' },
  spark: { name: 'spark', version: '3.5.3', adapter: '1.24.2' },
  dagster: { name: 'dagster', version: '1.9.3', adapter: '1.24.2' },
  flink: { name: 'flink', version: '1.19.1', adapter: '1.24.2' },
};

// ------------------------------------------------------------------------------------- schemas

type Fields = Array<[string, string]>;
const TS = 'timestamp with time zone';
const without = (fields: Fields, column: string): Fields => fields.filter(([c]) => c !== column);

const SHOP_ORDERS: Fields = [['id', 'bigint'], ['customer_id', 'bigint'], ['status', 'text'], ['total', 'numeric'], ['currency', 'text'], ['discount_code', 'text'], ['created_at', TS], ['updated_at', TS]];
const RAW_ORDERS: Fields = [['order_id', 'bigint'], ['customer_id', 'bigint'], ['status', 'text'], ['amount', 'numeric'], ['currency', 'text'], ['discount_code', 'text'], ['created_at', TS], ['updated_at', TS]];
const RAW_CUSTOMERS: Fields = [['customer_id', 'bigint'], ['email', 'text'], ['country', 'text'], ['created_at', TS]];
const STG_ORDERS: Fields = [['order_id', 'bigint'], ['customer_id', 'bigint'], ['status', 'text'], ['amount', 'numeric'], ['currency', 'text'], ['amount_usd', 'numeric'], ['discount_code', 'text'], ['ordered_at', TS]];
const DIM_CUSTOMERS: Fields = [
  ['customer_id', 'bigint'],
  ['email', 'text'],
  ['country', 'text'],
  ['signed_up_at', TS],
  ['first_order_at', TS],
  ['last_order_at', TS],
  ['lifetime_orders', 'bigint'],
  ['lifetime_value_usd', 'numeric'],
];
const FCT_ORDERS: Fields = [
  ['order_id', 'bigint'],
  ['customer_id', 'bigint'],
  ['status', 'text'],
  ['amount_usd', 'numeric'],
  ['discount_code', 'text'],
  ['is_first_order', 'boolean'],
  ['ordered_at', TS],
  ['order_date', 'date'],
  ['updated_at', TS],
];
const REVENUE_DAILY: Fields = [['day', 'date'], ['orders', 'bigint'], ['customers', 'bigint'], ['gross_revenue_usd', 'numeric'], ['refunds_usd', 'numeric'], ['net_revenue_usd', 'numeric'], ['updated_at', TS]];
const SEGMENTS: Fields = [['customer_id', 'bigint'], ['segment', 'text'], ['lifetime_value_usd', 'numeric'], ['updated_at', TS]];
const KAFKA_CLICKS: Fields = [['key', 'string'], ['value', 'string'], ['partition', 'int'], ['offset', 'bigint'], ['timestamp', 'timestamp']];
const CLICKSTREAM: Fields = [['event_id', 'string'], ['session_id', 'string'], ['customer_id', 'bigint'], ['event_type', 'string'], ['product_id', 'string'], ['occurred_at', 'timestamp']];
const FEATURES: Fields = [['customer_id', 'bigint'], ['product_id', 'string'], ['views_7d', 'int'], ['purchases_30d', 'int'], ['affinity', 'double'], ['feature_date', 'date']];
const RECS: Fields = [['customer_id', 'bigint'], ['product_id', 'string'], ['score', 'double'], ['rank', 'int'], ['model_version', 'string'], ['generated_at', 'timestamp']];

const DOCS: Record<string, { owner: string; description: string }> = {
  'acme.raw.orders': { owner: 'data-platform', description: 'Orders copied nightly from the shop database (shop.public.orders).' },
  'acme.staging.stg_orders': { owner: 'analytics-engineering', description: 'Cleaned orders with amounts converted to USD.' },
  'acme.analytics.dim_customers': { owner: 'analytics-engineering', description: 'One row per customer with lifetime order stats.' },
  'acme.analytics.fct_orders': { owner: 'analytics-engineering', description: 'One row per order: the source of all revenue reporting.' },
  'acme.finance.revenue_daily': { owner: 'finance-data', description: 'Daily gross, refunded and net revenue, read by the revenue dashboard.' },
  'acme.marketing.customer_segments': { owner: 'growth', description: 'Marketing segments: vip, loyal, at_risk, new and active.' },
  'ml/features_daily': { owner: 'ml-platform', description: 'Daily customer × product features for the recommender.' },
  'ml/product_recommendations': { owner: 'ml-platform', description: 'Top-10 product recommendations per customer, served by the storefront.' },
  'events/clickstream': { owner: 'data-platform', description: 'Sessionized storefront clickstream (Parquet, partitioned by hour).' },
  'dashboards/revenue_overview': { owner: 'finance-data', description: 'Looker: the executive revenue dashboard.' },
};

const output = (namespace: string, name: string, fields: Fields | undefined, extra: Partial<SampleDataset> = {}): SampleDataset => ({
  namespace,
  name,
  ...(fields ? { fields } : {}),
  ...DOCS[name],
  ...extra,
});
const input = (namespace: string, name: string, fields?: Fields): SampleDataset => ({ namespace, name, ...(fields ? { fields } : {}) });
const columnsOf =
  (namespace: string, name: string) =>
  (field: string, transformation?: string): SampleColumnInput[] => [transformation ? { namespace, name, field, transformation } : { namespace, name, field }];
const shopCol = columnsOf(SHOP, 'shop.public.orders');
const rawCol = columnsOf(WH, 'acme.raw.orders');
const custCol = columnsOf(WH, 'acme.raw.customers');
const stgCol = columnsOf(WH, 'acme.staging.stg_orders');
const dimCol = columnsOf(WH, 'acme.analytics.dim_customers');
const fctCol = columnsOf(WH, 'acme.analytics.fct_orders');
const revCol = columnsOf(WH, 'acme.finance.revenue_daily');
const clickCol = columnsOf(LAKE, 'events/clickstream');
const featCol = columnsOf(LAKE, 'ml/features_daily');
const kafkaCol = columnsOf(KAFKA, 'clickstream.raw');

// ------------------------------------------------------------------------------------ the SQL

const sqlLines = (...lines: string[]) => lines.join('\n');
// dbt's compiled code. Line 14 is the one that breaks when discount_code disappears upstream.
const STG_SQL = sqlLines(
  'with source as (',
  '    select * from "acme"."raw"."orders"',
  '),',
  '',
  'renamed as (',
  '    select',
  '        order_id,',
  '        customer_id,',
  '        lower(status) as status,',
  '        amount,',
  '        upper(currency) as currency,',
  "        round(amount * case upper(currency) when 'EUR' then 1.08",
  "            when 'GBP' then 1.27 when 'CAD' then 0.73 else 1 end, 2) as amount_usd,",
  "        nullif(trim(discount_code), '') as discount_code,",
  '        created_at as ordered_at',
  '    from source',
  '    where created_at > (select max(ordered_at) from "acme"."staging"."stg_orders")',
  ')',
  '',
  'select * from renamed',
);
const DIM_SQL = sqlLines(
  'with customers as (',
  '    select * from "acme"."raw"."customers"',
  '),',
  '',
  'order_stats as (',
  '    select',
  '        customer_id,',
  '        min(ordered_at) as first_order_at,',
  '        max(ordered_at) as last_order_at,',
  '        count(*) as lifetime_orders,',
  "        sum(amount_usd) filter (where status = 'completed') as lifetime_value_usd",
  '    from "acme"."staging"."stg_orders"',
  '    group by customer_id',
  ')',
  '',
  'select',
  '    c.customer_id,',
  '    c.email,',
  '    c.country,',
  '    c.created_at as signed_up_at,',
  '    s.first_order_at,',
  '    s.last_order_at,',
  '    coalesce(s.lifetime_orders, 0) as lifetime_orders,',
  '    coalesce(s.lifetime_value_usd, 0) as lifetime_value_usd',
  'from customers c',
  'left join order_stats s using (customer_id)',
);
const FCT_SQL = sqlLines(
  'select',
  '    o.order_id,',
  '    o.customer_id,',
  '    o.status,',
  '    o.amount_usd,',
  '    o.discount_code,',
  '    row_number() over (partition by o.customer_id order by o.ordered_at, o.order_id) = 1 as is_first_order,',
  '    o.ordered_at,',
  "    (o.ordered_at at time zone 'UTC')::date as order_date,",
  '    now() as updated_at',
  'from "acme"."staging"."stg_orders" o',
  'join "acme"."analytics"."dim_customers" c using (customer_id)',
  'where o.ordered_at > (select max(ordered_at) from "acme"."analytics"."fct_orders")',
);
const loadSql = (day: string) =>
  sqlLines(
    'INSERT INTO finance.revenue_daily (day, orders, customers, gross_revenue_usd, refunds_usd, net_revenue_usd, updated_at)',
    'SELECT order_date, count(*), count(DISTINCT customer_id),',
    "       sum(amount_usd) FILTER (WHERE status <> 'cancelled'),",
    "       sum(amount_usd) FILTER (WHERE status = 'refunded'),",
    "       sum(amount_usd) FILTER (WHERE status = 'completed'),",
    '       now()',
    'FROM analytics.fct_orders',
    `WHERE order_date = DATE '${day}'`,
    'GROUP BY order_date',
  );

const STG_ERROR = (() => {
  const lines = STG_SQL.split('\n');
  const n = lines.findIndex((l) => l.includes('trim(discount_code)'));
  const code = lines[n]!.trim();
  const prefix = `LINE ${n + 1}: `;
  return [
    'Database Error in model stg_orders (models/staging/stg_orders.sql)',
    '  column "discount_code" does not exist',
    `  ${prefix}${code}`,
    `  ${' '.repeat(prefix.length + code.indexOf('discount_code'))}^`,
    '  compiled code at target/run/acme_analytics/models/staging/stg_orders.sql',
  ].join('\n');
})();
const AIRFLOW_SITE = '/home/airflow/.local/lib/python3.11/site-packages';
const TRANSFORM_ERROR = 'AirflowException: dbt build failed with exit code 1: 1 error, 2 skipped (stg_orders: column "discount_code" does not exist)';
const TRANSFORM_TRACE = [
  'Traceback (most recent call last):',
  `  File "${AIRFLOW_SITE}/airflow/models/taskinstance.py", line 768, in _execute_task`,
  '    result = _execute_callable(context=context, **execute_callable_kwargs)',
  `  File "${AIRFLOW_SITE}/airflow/operators/python.py", line 238, in execute`,
  '    return_value = self.execute_callable()',
  '  File "/opt/airflow/dags/daily_orders_etl.py", line 61, in run_dbt_build',
  '    raise AirflowException(f"dbt build failed with exit code {result.returncode}: {summary}")',
  `airflow.exceptions.${TRANSFORM_ERROR}`,
].join('\n');
const LOAD_ERROR = 'psycopg2.OperationalError: server closed the connection unexpectedly\n\tThis probably means the server terminated abnormally\n\tbefore or while processing the request.';
const LOAD_TRACE = [
  'Traceback (most recent call last):',
  `  File "${AIRFLOW_SITE}/airflow/models/taskinstance.py", line 768, in _execute_task`,
  '    result = _execute_callable(context=context, **execute_callable_kwargs)',
  `  File "${AIRFLOW_SITE}/airflow/providers/common/sql/operators/sql.py", line 290, in execute`,
  '    output = hook.run(',
  `  File "${AIRFLOW_SITE}/airflow/providers/common/sql/hooks/sql.py", line 513, in _run_command`,
  '    cur.execute(sql_statement)',
  LOAD_ERROR,
].join('\n');

// ------------------------------------------------------------------------- deterministic noise

const rnd = (seed: number) => {
  const x = Math.sin(seed * 12.9898) * 43_758.5453;
  return x - Math.floor(x);
};
/** In [-1, 1]; today and yesterday stay close to normal so the anomaly bands only trip on the story. */
const jitter = (k: number, salt: number) => (2 * rnd(k * 101 + salt) - 1) * (k <= 1 ? 0.25 : 1);
const scaled = (ms: number, k: number, salt: number, spread: number) => Math.round(ms * (1 + spread * jitter(k, salt)));

const CURRENCIES = ['USD', 'USD', 'USD', 'EUR', 'GBP', 'CAD'];
const FX: Record<string, number> = { USD: 1, EUR: 1.08, GBP: 1.27, CAD: 0.73 };
const COUNTRIES = ['US', 'US', 'US', 'GB', 'DE', 'FR', 'CA', 'NL', 'SE', 'AU'];
const FIRST_NAMES = ['ada', 'grace', 'alan', 'katherine', 'linus', 'barbara', 'dennis', 'margaret', 'ken', 'radia', 'edsger', 'frances'];
const round2 = (n: number) => Math.round(n * 100) / 100;
/** Order g's amount in its own currency and in USD (the same formulas as the warehouse data). */
const amountOf = (g: number) => (NEGATIVE_ORDERS.includes(g) ? -1 : 1) * round2(12 + ((g * 7919) % 9000) / 37);
const usdOf = (g: number) => round2(amountOf(g) * FX[CURRENCIES[g % 6]!]!);

type Ref = { runId: string; namespace: string; name: string };
const ref = (engine: Engine, name: string): Ref => ({ runId: randomUUID(), namespace: JOB_NAMESPACES[engine], name });
const ENGINE_FACET = 'https://openlineage.io/spec/facets/1-1-1/ProcessingEngineRunFacet.json#/$defs/ProcessingEngineRunFacet';

// ------------------------------------------------------------------------------- the pipelines

/**
 * The OpenLineage events of 14 days of the Acme stack. `anchor` is when today's DAG run started
 * (6 hours ago); `cron` is its schedule.
 */
function buildEvents(anchor: number, cron: string): Array<Record<string, unknown>> {
  const D = (k: number) => anchor - k * DAY;
  const firstOrderAt = anchor - ORDER_DAYS * DAY;
  /** The first order created at or after `t` (1-based). */
  const orderAt = (t: number) => Math.min(ORDERS + 1, Math.max(1, Math.ceil((t - firstOrderAt) / ORDER_EVERY_MS) + 1));
  const weekend = (t: number) => [0, 6].includes(new Date(t).getUTCDay());
  const dayOrders = (k: number) => Math.round(1250 * (weekend(D(k) - DAY) ? 0.94 : 1) * (1 + 0.03 * jitter(k, 2)));
  const dimRows = (k: number) => CUSTOMERS - 30 * Math.max(0, k - 1);
  const events: Array<Record<string, unknown>> = [];

  const emit = (engine: Engine, run: Omit<SampleRun, 'producer'>) => {
    const e = ENGINES[engine];
    for (const ev of sampleRunEvents({ ...run, producer: PRODUCERS[engine] })) {
      const facets = (ev.run as { facets: Record<string, unknown> }).facets;
      facets.processing_engine = { _producer: PRODUCERS[engine], _schemaURL: ENGINE_FACET, name: e.name, version: e.version, openlineageAdapterVersion: e.adapter };
      events.push(ev);
    }
  };

  const pipelineDay = (k: number) => {
    const d = D(k);
    const broken = k === 0;
    const nominal = { start: d - DAY, end: d };
    const rows = dayOrders(k);
    let min = Infinity;
    let max = -Infinity;
    let minUsd = Infinity;
    let maxUsd = -Infinity;
    for (let g = orderAt(d - DAY); g < orderAt(d); g++) {
      min = Math.min(min, amountOf(g));
      max = Math.max(max, amountOf(g));
      minUsd = Math.min(minUsd, usdOf(g));
      maxUsd = Math.max(maxUsd, usdOf(g));
    }
    const dag = ref('airflow', 'daily_orders_etl');
    const task = (r: Ref, upstream: string[], attempt = 1) => ({
      ...r,
      parent: dag,
      root: dag,
      jobType: { integration: 'AIRFLOW', jobType: 'TASK' },
      attempt,
      upstream,
      nominal,
    });

    // extract_orders: shop.public.orders → raw.orders. Today the shop's schema lost discount_code.
    const extract = ref('airflow', 'daily_orders_etl.extract_orders');
    const exStart = d + 10_000;
    const exEnd = exStart + scaled(240_000, k, 3, 0.08);
    const shopFields = broken ? without(SHOP_ORDERS, 'discount_code') : SHOP_ORDERS;
    const rawFields = broken ? without(RAW_ORDERS, 'discount_code') : RAW_ORDERS;
    emit('airflow', {
      ...task(extract, []),
      start: exStart,
      end: exEnd,
      inputs: [input(SHOP, 'shop.public.orders', shopFields)],
      outputs: [
        output(WH, 'acme.raw.orders', rawFields, {
          rows,
          bytes: rows * 212,
          columnLineage: Object.fromEntries(rawFields.map(([c]) => [c, shopCol(c === 'order_id' ? 'id' : c === 'amount' ? 'total' : c)])),
          columnMetrics: {
            order_id: { nullCount: 0, distinctCount: rows, count: rows },
            customer_id: { nullCount: 0, count: rows },
            status: { nullCount: 0, distinctCount: 3, count: rows },
            currency: { nullCount: 0, distinctCount: 4, count: rows },
            amount: { nullCount: 0, count: rows, min, max },
          },
        }),
      ],
    });

    // transform_orders runs `dbt build`: stg_orders → dim_customers → fct_orders.
    const transform = ref('airflow', 'daily_orders_etl.transform_orders');
    const trStart = exEnd + 5_000;
    const dbtRun = ref('dbt', 'dbt-run-acme_analytics');
    const dbtStart = trStart + 8_000;
    const model = (r: Ref) => ({ ...r, parent: dbtRun, root: dag, jobType: { integration: 'DBT', jobType: 'MODEL' }, owner: 'analytics-engineering' });
    const stg = ref('dbt', 'acme_analytics.stg_orders');
    const stgStart = dbtStart + 6_000;
    let dbtEnd: number;
    if (broken) {
      const stgEnd = stgStart + 12_000;
      emit('dbt', {
        ...model(stg),
        start: stgStart,
        end: stgEnd,
        outcome: 'FAIL',
        sql: STG_SQL,
        error: STG_ERROR,
        inputs: [input(WH, 'acme.raw.orders', rawFields)],
        outputs: [output(WH, 'acme.staging.stg_orders', STG_ORDERS)],
      });
      dbtEnd = stgEnd + 4_000;
    } else {
      const flaky = [1, 3, 7, 10].includes(k);
      const stgEnd = stgStart + scaled(45_000, k, 5, 0.1);
      emit('dbt', {
        ...model(stg),
        start: stgStart,
        end: stgEnd,
        sql: STG_SQL,
        inputs: [input(WH, 'acme.raw.orders', RAW_ORDERS)],
        outputs: [
          output(WH, 'acme.staging.stg_orders', STG_ORDERS, {
            rows,
            bytes: rows * 236,
            columnLineage: {
              order_id: rawCol('order_id'),
              customer_id: rawCol('customer_id'),
              status: rawCol('status', 'DIRECT/TRANSFORMATION'),
              amount: rawCol('amount'),
              currency: rawCol('currency', 'DIRECT/TRANSFORMATION'),
              amount_usd: [...rawCol('amount', 'DIRECT/TRANSFORMATION'), ...rawCol('currency', 'INDIRECT/CONDITIONAL')],
              discount_code: rawCol('discount_code', 'DIRECT/TRANSFORMATION'),
              ordered_at: rawCol('created_at'),
            },
            columnMetrics: {
              order_id: { nullCount: 0, distinctCount: rows, count: rows },
              status: { nullCount: 0, distinctCount: flaky ? 4 : 3, count: rows },
              amount_usd: { nullCount: 0, count: rows, min: minUsd, max: maxUsd },
            },
            assertions: [
              { assertion: 'not_null_stg_orders_order_id', success: true, column: 'order_id' },
              {
                assertion: 'accepted_values_stg_orders_status',
                success: !flaky,
                column: 'status',
                severity: 'warn',
                ...(flaky ? { message: "Got 3 results, configured to warn if != 0: status 'partially_refunded' is not one of completed, refunded, cancelled", failures: 3 } : {}),
              },
            ],
          }),
        ],
      });
      const dim = ref('dbt', 'acme_analytics.dim_customers');
      const dimStart = stgEnd + 2_000;
      const dimEnd = dimStart + scaled(70_000, k, 6, 0.1);
      const customers = dimRows(k);
      emit('dbt', {
        ...model(dim),
        start: dimStart,
        end: dimEnd,
        sql: DIM_SQL,
        inputs: [input(WH, 'acme.staging.stg_orders', STG_ORDERS), input(WH, 'acme.raw.customers', RAW_CUSTOMERS)],
        outputs: [
          output(WH, 'acme.analytics.dim_customers', DIM_CUSTOMERS, {
            rows: customers,
            bytes: customers * 148,
            columnLineage: {
              customer_id: custCol('customer_id'),
              email: custCol('email'),
              country: custCol('country'),
              signed_up_at: custCol('created_at'),
              first_order_at: stgCol('ordered_at', 'DIRECT/AGGREGATION'),
              last_order_at: stgCol('ordered_at', 'DIRECT/AGGREGATION'),
              lifetime_orders: stgCol('order_id', 'DIRECT/AGGREGATION'),
              lifetime_value_usd: [...stgCol('amount_usd', 'DIRECT/AGGREGATION'), ...stgCol('status', 'INDIRECT/FILTER')],
            },
            columnMetrics: {
              customer_id: { nullCount: 0, distinctCount: customers, count: customers },
              email: { nullCount: Math.round(customers * 0.004), count: customers },
            },
            assertions: [
              { assertion: 'unique_dim_customers_customer_id', success: true, column: 'customer_id' },
              { assertion: 'not_null_dim_customers_customer_id', success: true, column: 'customer_id' },
            ],
          }),
        ],
      });
      const fct = ref('dbt', 'acme_analytics.fct_orders');
      const fctStart = dimEnd + 2_000;
      const fctEnd = fctStart + scaled(95_000, k, 7, 0.1);
      emit('dbt', {
        ...model(fct),
        start: fctStart,
        end: fctEnd,
        sql: FCT_SQL,
        inputs: [input(WH, 'acme.staging.stg_orders', STG_ORDERS), input(WH, 'acme.analytics.dim_customers', DIM_CUSTOMERS)],
        outputs: [
          output(WH, 'acme.analytics.fct_orders', FCT_ORDERS, {
            rows,
            bytes: rows * 190,
            columnLineage: {
              order_id: stgCol('order_id'),
              customer_id: stgCol('customer_id'),
              status: stgCol('status'),
              amount_usd: stgCol('amount_usd'),
              discount_code: stgCol('discount_code'),
              is_first_order: [...stgCol('ordered_at', 'INDIRECT/WINDOW'), ...stgCol('customer_id', 'INDIRECT/WINDOW')],
              ordered_at: stgCol('ordered_at'),
              order_date: stgCol('ordered_at', 'DIRECT/TRANSFORMATION'),
            },
            columnMetrics: {
              order_id: { nullCount: 0, distinctCount: rows, count: rows },
              amount_usd: { nullCount: 0, count: rows, min: minUsd, max: maxUsd },
            },
            assertions: [
              { assertion: 'not_null_fct_orders_order_id', success: true, column: 'order_id' },
              { assertion: 'unique_fct_orders_order_id', success: true, column: 'order_id' },
              { assertion: 'relationships_fct_orders_customer_id__customer_id__ref_dim_customers_', success: true, column: 'customer_id' },
            ],
          }),
        ],
      });
      dbtEnd = fctEnd + 4_000;
    }
    emit('dbt', {
      ...dbtRun,
      parent: transform,
      root: dag,
      jobType: { integration: 'DBT', jobType: 'JOB' },
      owner: 'analytics-engineering',
      start: dbtStart,
      end: dbtEnd,
      ...(broken ? { outcome: 'FAIL' as const, error: 'dbt build failed: 1 of 3 models errored (stg_orders), 2 skipped' } : {}),
    });
    const trEnd = dbtEnd + 3_000;
    emit('airflow', { ...task(transform, ['extract_orders']), start: trStart, end: trEnd, ...(broken ? { error: TRANSFORM_ERROR, stackTrace: TRANSFORM_TRACE } : {}) });

    let dagEnd = trEnd + 2_000;
    if (!broken) {
      // load_warehouse: fct_orders → finance.revenue_daily. Six days ago its first try lost the connection.
      const day = new Date(nominal.start).toISOString().slice(0, 10);
      const revenue = output(WH, 'acme.finance.revenue_daily', REVENUE_DAILY, {
        rows: 1,
        bytes: 160,
        columnLineage: {
          day: fctCol('order_date'),
          orders: fctCol('order_id', 'DIRECT/AGGREGATION'),
          customers: fctCol('customer_id', 'DIRECT/AGGREGATION'),
          gross_revenue_usd: [...fctCol('amount_usd', 'DIRECT/AGGREGATION'), ...fctCol('status', 'INDIRECT/FILTER')],
          refunds_usd: [...fctCol('amount_usd', 'DIRECT/AGGREGATION'), ...fctCol('status', 'INDIRECT/FILTER')],
          net_revenue_usd: [...fctCol('amount_usd', 'DIRECT/AGGREGATION'), ...fctCol('status', 'INDIRECT/FILTER')],
        },
      });
      let ldStart = trEnd + 5_000;
      if (k === 6) {
        const failed = ref('airflow', 'daily_orders_etl.load_warehouse');
        const failEnd = ldStart + 35_000;
        emit('airflow', {
          ...task(failed, ['transform_orders']),
          start: ldStart,
          end: failEnd,
          sql: loadSql(day),
          error: LOAD_ERROR,
          stackTrace: LOAD_TRACE,
          inputs: [input(WH, 'acme.analytics.fct_orders', FCT_ORDERS)],
          outputs: [output(WH, 'acme.finance.revenue_daily', REVENUE_DAILY)],
        });
        ldStart = failEnd + 300_000;
      }
      const load = ref('airflow', 'daily_orders_etl.load_warehouse');
      const ldEnd = ldStart + scaled(180_000, k, 9, 0.1);
      emit('airflow', {
        ...task(load, ['transform_orders'], k === 6 ? 2 : 1),
        start: ldStart,
        end: ldEnd,
        sql: loadSql(day),
        inputs: [input(WH, 'acme.analytics.fct_orders', FCT_ORDERS)],
        outputs: [revenue],
      });
      const refresh = ref('airflow', 'daily_orders_etl.refresh_revenue_dashboard');
      const rfStart = ldEnd + 5_000;
      const rfEnd = rfStart + scaled(40_000, k, 10, 0.15);
      emit('airflow', {
        ...task(refresh, ['load_warehouse']),
        start: rfStart,
        end: rfEnd,
        inputs: [input(WH, 'acme.finance.revenue_daily', REVENUE_DAILY)],
        outputs: [
          output(LOOKER, 'dashboards/revenue_overview', undefined, {
            columnLineage: { net_revenue_usd: revCol('net_revenue_usd'), orders: revCol('orders') },
          }),
        ],
      });
      dagEnd = rfEnd + 2_000;
    }
    emit('airflow', {
      ...dag,
      jobType: { integration: 'AIRFLOW', jobType: 'DAG' },
      dag: { schedule: cron, owner: 'data-platform', tags: ['orders', 'finance', 'tier-1'], description: 'Nightly orders pipeline: shop DB → raw → dbt models → finance revenue → Looker.' },
      owner: 'data-platform',
      description: 'Nightly orders pipeline: shop DB → raw → dbt models → finance revenue → Looker.',
      start: d + 3_000,
      end: dagEnd,
      nominal,
      ...(broken ? { error: 'task_failure: transform_orders failed; load_warehouse and refresh_revenue_dashboard were not run (upstream_failed)' } : {}),
    });
  };

  // Spark: nightly recommender training. Today the features input more than doubled: a slow run.
  const sparkDay = (k: number) => {
    const start = D(k) + HOUR;
    const duration = Math.round(scaled(1_320_000, k, 11, 0.06) * (k === 0 ? 2.6 : 1));
    const end = start + duration;
    const app = ref('spark', 'recommendations_training');
    emit('spark', {
      ...app,
      jobType: { integration: 'SPARK', jobType: 'APPLICATION' },
      owner: 'ml-platform',
      description: 'Nightly ALS training for the storefront product recommendations.',
      start,
      end,
      nominal: { start },
    });
    const child = (name: string) => ({ ...ref('spark', `recommendations_training.${name}`), parent: app, root: app, jobType: { integration: 'SPARK', jobType: 'JOB' } });
    const featuresEnd = start + Math.round(duration * 0.45);
    const featureRows = Math.round(410_000 * (1 + 0.05 * jitter(k, 12)) * (k === 0 ? 2.5 : 1));
    emit('spark', {
      ...child('build_features'),
      start: start + 20_000,
      end: featuresEnd,
      inputs: [input(LAKE, 'events/clickstream', CLICKSTREAM), input(WH, 'acme.analytics.fct_orders', FCT_ORDERS)],
      outputs: [
        output(LAKE, 'ml/features_daily', FEATURES, {
          rows: featureRows,
          bytes: featureRows * 61,
          columnLineage: {
            customer_id: [...clickCol('customer_id'), ...fctCol('customer_id')],
            product_id: clickCol('product_id'),
            views_7d: [...clickCol('event_id', 'DIRECT/AGGREGATION'), ...clickCol('event_type', 'INDIRECT/FILTER')],
            purchases_30d: fctCol('order_id', 'DIRECT/AGGREGATION'),
            affinity: [...clickCol('event_id', 'DIRECT/TRANSFORMATION'), ...fctCol('order_id', 'DIRECT/TRANSFORMATION')],
          },
        }),
      ],
    });
    emit('spark', {
      ...child('train_als_model'),
      start: featuresEnd + 5_000,
      end: end - 10_000,
      inputs: [input(LAKE, 'ml/features_daily', FEATURES)],
      outputs: [
        output(LAKE, 'ml/product_recommendations', RECS, {
          rows: 80_000,
          bytes: 80_000 * 54,
          columnLineage: {
            customer_id: featCol('customer_id'),
            product_id: featCol('product_id'),
            score: [...featCol('affinity', 'DIRECT/TRANSFORMATION'), ...featCol('views_7d', 'DIRECT/TRANSFORMATION'), ...featCol('purchases_30d', 'DIRECT/TRANSFORMATION')],
            rank: featCol('affinity', 'INDIRECT/SORT'),
          },
        }),
      ],
    });
  };

  // Dagster: marketing segments from dim_customers (today it reads yesterday's build).
  const dagsterDay = (k: number) => {
    const start = D(k) + 3 * HOUR;
    const rows = dimRows(k);
    emit('dagster', {
      ...ref('dagster', 'customer_segments'),
      jobType: { integration: 'DAGSTER', jobType: 'JOB' },
      owner: 'growth',
      description: 'Scores every customer into a marketing segment.',
      start,
      end: start + scaled(120_000, k, 13, 0.1),
      inputs: [input(WH, 'acme.analytics.dim_customers', DIM_CUSTOMERS)],
      outputs: [
        output(WH, 'acme.marketing.customer_segments', SEGMENTS, {
          rows,
          bytes: rows * 64,
          columnLineage: {
            customer_id: dimCol('customer_id'),
            segment: [
              ...dimCol('lifetime_value_usd', 'INDIRECT/CONDITIONAL'),
              ...dimCol('lifetime_orders', 'INDIRECT/CONDITIONAL'),
              ...dimCol('last_order_at', 'INDIRECT/CONDITIONAL'),
              ...dimCol('signed_up_at', 'INDIRECT/CONDITIONAL'),
            ],
            lifetime_value_usd: dimCol('lifetime_value_usd'),
          },
          columnMetrics: { segment: { nullCount: 0, distinctCount: 5, count: rows } },
        }),
      ],
    });
  };

  for (let k = DAYS - 1; k >= 0; k--) {
    pipelineDay(k);
    sparkDay(k);
    dagsterDay(k);
  }

  // Flink: a streaming job, running since its last deploy six days ago.
  emit('flink', {
    ...ref('flink', 'clickstream_sessionizer'),
    jobType: { integration: 'FLINK', jobType: 'JOB', processingType: 'STREAMING' },
    owner: 'data-platform',
    description: 'Sessionizes the storefront clickstream from Kafka into the data lake.',
    start: anchor - 6 * DAY + 17 * MIN,
    end: null,
    inputs: [input(KAFKA, 'clickstream.raw', KAFKA_CLICKS)],
    outputs: [
      output(LAKE, 'events/clickstream', CLICKSTREAM, {
        columnLineage: Object.fromEntries(CLICKSTREAM.map(([c]) => [c, kafkaCol('value', 'DIRECT/TRANSFORMATION')])),
      }),
    ],
  });

  // The root cause: two hours before today's run the shop team's migration dropped discount_code.
  const producer = 'https://github.com/OpenLineage/OpenLineage/tree/1.24.2/client/python';
  const facet = (name: string) => ({ _producer: producer, _schemaURL: `https://openlineage.io/spec/facets/1-0-1/${name}.json` });
  events.push({
    eventTime: new Date(anchor - 2 * HOUR).toISOString(),
    producer,
    schemaURL: 'https://openlineage.io/spec/2-0-2/OpenLineage.json#/$defs/DatasetEvent',
    dataset: {
      namespace: SHOP,
      name: 'shop.public.orders',
      facets: {
        schema: { ...facet('SchemaDatasetFacet'), fields: without(SHOP_ORDERS, 'discount_code').map(([name, type]) => ({ name, type })) },
        lifecycleStateChange: { ...facet('LifecycleStateChangeDatasetFacet'), lifecycleStateChange: 'ALTER' },
        version: { ...facet('DatasetVersionDatasetFacet'), datasetVersion: '0142_drop_discount_code' },
        dataSource: { ...facet('DatasourceDatasetFacet'), name: SHOP, uri: SHOP },
        documentation: { ...facet('DocumentationDatasetFacet'), description: 'Orders of the Acme shop (owned by the checkout team).' },
      },
    },
  });
  return events;
}

// ---------------------------------------------------------------------------------- monitors

function monitorBodies(cron: string, serviceId: string | null, channelIds: string[]) {
  const pages = { serviceId, channelIds };
  const notifies = { serviceId: null, channelIds };
  return [
    {
      name: 'Pipeline failed',
      type: 'job_failed',
      template: 'job-failed',
      target: { kind: 'job', pattern: '', topLevelOnly: true },
      config: { consecutive: 1 },
      severity: 'high',
      ...pages,
    },
    {
      name: 'daily_orders_etl is late',
      type: 'job_late',
      template: 'job-late',
      target: { kind: 'job', pattern: 'daily_orders_etl' },
      config: { cron, timezone: 'UTC', graceMinutes: 30 },
      severity: 'high',
      ...pages,
    },
    {
      name: 'Run much slower than usual',
      type: 'job_duration',
      template: 'job-duration',
      target: { kind: 'job', pattern: '', topLevelOnly: true },
      config: { sensitivity: 3, minRuns: 5, window: 30, direction: 'above' },
      severity: 'warning',
      ...notifies,
    },
    {
      name: 'fct_orders is stale',
      type: 'freshness',
      template: 'freshness',
      target: { kind: 'dataset', pattern: 'acme.analytics.fct_orders' },
      config: { maxHours: 26 },
      severity: 'warning',
      ...notifies,
    },
    {
      name: 'Breaking schema change',
      type: 'schema_change',
      template: 'schema-breaking',
      target: { kind: 'dataset', pattern: 'acme.*' },
      config: { includeAdditive: false, autoResolveHours: 48 },
      severity: 'high',
      ...pages,
    },
    {
      name: 'dbt test failures',
      type: 'dbt_test',
      template: 'dbt-tests',
      target: { kind: 'dataset', pattern: 'acme.*' },
      config: { includeWarnings: true },
      severity: 'warning',
      ...notifies,
    },
    {
      name: 'Orders volume anomaly',
      type: 'volume',
      template: 'volume',
      target: { kind: 'dataset', pattern: 'acme.raw.orders' },
      config: { sensitivity: 3, minRuns: 7, direction: 'both' },
      severity: 'warning',
      ...notifies,
    },
    {
      name: 'Null customer ids',
      type: 'column_threshold',
      template: 'null-rate',
      target: { kind: 'dataset', pattern: 'acme.raw.orders' },
      config: { column: 'customer_id', metric: 'null_rate', op: '>', threshold: 1 },
      severity: 'warning',
      ...notifies,
    },
  ];
}

// ------------------------------------------------------------------------- warehouse checks

interface CheckDef {
  name: string;
  type: WarehouseCheckType;
  table?: string;
  column?: string;
  sql?: string;
  op: Comparator;
  threshold: number;
  severity: 'high' | 'warning';
  pages?: boolean;
  /** What the check returned at time `t` (for the history). */
  valueAt: (t: number) => number;
}

const NEGATIVE_SQL =
  "SELECT o.order_id, c.email, o.amount_usd, o.status FROM analytics.fct_orders o JOIN analytics.dim_customers c USING (customer_id) WHERE o.amount_usd < 0 AND o.status <> 'refunded'";

function checkDefs(anchor: number): CheckDef[] {
  const firstOrderAt = anchor - ORDER_DAYS * DAY;
  /** Rows in raw.orders at time t: each daily extract (done ~5 minutes after the DAG starts) adds a day. */
  const loaded = (t: number) => {
    const k = Math.max(0, Math.ceil((anchor + 10 * MIN - t) / DAY));
    return Math.min(ORDERS, Math.ceil((anchor - k * DAY - firstOrderAt) / ORDER_EVERY_MS));
  };
  return [
    {
      name: 'raw.orders is fresh',
      type: 'freshness',
      table: 'raw.orders',
      column: 'updated_at',
      op: '<',
      threshold: 26 * 3600,
      severity: 'warning',
      valueAt: (t) => Math.max(0, Math.round((t - (firstOrderAt + (loaded(t) - 1) * ORDER_EVERY_MS + 5 * MIN)) / 1000)),
    },
    { name: 'raw.orders has rows', type: 'row_count', table: 'raw.orders', op: '>', threshold: 1000, severity: 'warning', valueAt: loaded },
    { name: 'Customer emails present', type: 'null_pct', table: 'analytics.dim_customers', column: 'email', op: '<', threshold: 1, severity: 'warning', valueAt: () => 0.4 },
    { name: 'Known currencies only', type: 'distinct_count', table: 'raw.orders', column: 'currency', op: '<=', threshold: 4, severity: 'warning', valueAt: () => 4 },
    {
      name: 'No unflagged negative orders',
      type: 'custom_sql',
      sql: NEGATIVE_SQL,
      op: '<=',
      threshold: 0,
      severity: 'high',
      pages: true,
      // The three bad orders landed in fct_orders with the run two days ago.
      valueAt: (t) => (t >= anchor - 2 * DAY + 8 * MIN ? NEGATIVE_ORDERS.length : 0),
    },
  ];
}

/** Two weeks of results, as if the check had run every 6 hours; the next run is due now. */
async function backfillCheck(ctx: Ctx, checkId: string, def: CheckDef, salt: number, now: number): Promise<void> {
  const rows = [];
  for (let j = CHECK_HISTORY; j >= 1; j--) {
    const at = new Date(now - j * CHECK_EVERY_MINUTES * MIN);
    const value = def.valueAt(at.getTime());
    rows.push({
      checkId,
      at,
      status: compare(value, def.op, def.threshold) ? 'pass' : 'fail',
      value,
      violations: def.type === 'custom_sql' ? value : null,
      durationMs: 20 + Math.round(rnd(j * 7 + salt) * 100),
      message: checkMessage(def.type, def.op, def.threshold, value),
      samples: [],
    });
  }
  await ctx.db.insert(dataobsCheckResults).values(rows);
  const last = rows[rows.length - 1]!;
  await ctx.db
    .update(dataobsChecks)
    .set({ lastRunAt: last.at, lastStatus: last.status, lastValue: last.value, lastMessage: last.message })
    .where(eq(dataobsChecks.id, checkId));
}

// ------------------------------------------------------------------------- the demo warehouse

function warehouseSql(anchor: number): string {
  const at = `'${new Date(anchor).toISOString()}'::timestamptz`;
  const list = (xs: string[]) => `ARRAY[${xs.map((x) => `'${x}'`).join(', ')}]`;
  const table = (name: string, fields: Fields, select: Record<string, string>, from: string) =>
    `CREATE TABLE ${name} (${fields.map(([c, t]) => `${c} ${t}`).join(', ')});\n` +
    `INSERT INTO ${name} (${fields.map(([c]) => c).join(', ')}) SELECT ${fields.map(([c]) => select[c] ?? c).join(', ')} FROM ${from};`;
  return [
    "SET TIME ZONE 'UTC';",
    ...SCHEMAS.map((s) => `CREATE SCHEMA ${s};`),
    table(
      'raw.customers',
      RAW_CUSTOMERS,
      {
        customer_id: 'c',
        email: `CASE WHEN c % 250 = 0 THEN NULL ELSE (${list(FIRST_NAMES)})[1 + c % ${FIRST_NAMES.length}] || '.' || c || '@example.com' END`,
        country: `(${list(COUNTRIES)})[1 + c % ${COUNTRIES.length}]`,
        created_at: `${at} - interval '400 days' + c * interval '1 hour'`,
      },
      `generate_series(1, ${CUSTOMERS}) AS c`,
    ),
    `CREATE TEMP TABLE gen AS SELECT g, 1000000 + g AS order_id, 1 + (g * 7919) % ${CUSTOMERS} AS customer_id,
       CASE WHEN g % 29 = 0 THEN 'refunded' WHEN g % 31 = 0 THEN 'cancelled' ELSE 'completed' END AS status,
       CASE WHEN g IN (${NEGATIVE_ORDERS.join(', ')}) THEN -1 ELSE 1 END * round(12 + ((g * 7919) % 9000) / 37.0, 2) AS amount,
       (${list(CURRENCIES)})[1 + g % ${CURRENCIES.length}] AS currency,
       CASE WHEN g % 7 = 0 THEN 'SPRING' || (10 + g % 3) END AS discount_code,
       ${at} - interval '${ORDER_DAYS} days' + (g - 1) * interval '${ORDER_EVERY_MS / 1000} seconds' AS created_at
     FROM generate_series(1, ${ORDERS}) AS g;`,
    // The shop's migration already dropped discount_code, and today's extract copied that schema.
    table('raw.orders', without(RAW_ORDERS, 'discount_code'), { updated_at: "created_at + interval '5 minutes'" }, 'gen'),
    // Today's dbt build failed: the models hold the data up to yesterday's run.
    table(
      'staging.stg_orders',
      STG_ORDERS,
      { amount_usd: "round(amount * CASE currency WHEN 'EUR' THEN 1.08 WHEN 'GBP' THEN 1.27 WHEN 'CAD' THEN 0.73 ELSE 1 END, 2)", ordered_at: 'created_at' },
      `gen WHERE created_at < ${at} - interval '1 day'`,
    ),
    table(
      'analytics.dim_customers',
      DIM_CUSTOMERS,
      {
        customer_id: 'c.customer_id',
        email: 'c.email',
        country: 'c.country',
        signed_up_at: 'c.created_at',
        first_order_at: 'o.first_order_at',
        last_order_at: 'o.last_order_at',
        lifetime_orders: 'coalesce(o.orders, 0)',
        lifetime_value_usd: 'coalesce(o.ltv, 0)',
      },
      `raw.customers c LEFT JOIN (SELECT customer_id, min(ordered_at) AS first_order_at, max(ordered_at) AS last_order_at, count(*) AS orders,
         sum(amount_usd) FILTER (WHERE status = 'completed') AS ltv FROM staging.stg_orders GROUP BY customer_id) o ON o.customer_id = c.customer_id`,
    ),
    table(
      'analytics.fct_orders',
      FCT_ORDERS,
      {
        is_first_order: 'row_number() OVER (PARTITION BY customer_id ORDER BY ordered_at, order_id) = 1',
        order_date: "(ordered_at AT TIME ZONE 'UTC')::date",
        // Each order landed with the daily run after it (8 minutes past the DAG's start).
        updated_at: `${at} - floor(extract(epoch FROM ${at} - ordered_at) / 86400)::int * interval '1 day' + interval '8 minutes'`,
      },
      'staging.stg_orders',
    ),
    table(
      'finance.revenue_daily',
      REVENUE_DAILY,
      {
        day: 'order_date',
        orders: 'count(*)',
        customers: 'count(DISTINCT customer_id)',
        gross_revenue_usd: "coalesce(sum(amount_usd) FILTER (WHERE status <> 'cancelled'), 0)",
        refunds_usd: "coalesce(sum(amount_usd) FILTER (WHERE status = 'refunded'), 0)",
        net_revenue_usd: "coalesce(sum(amount_usd) FILTER (WHERE status = 'completed'), 0)",
        updated_at: 'max(updated_at)',
      },
      'analytics.fct_orders GROUP BY order_date',
    ),
    table(
      'marketing.customer_segments',
      SEGMENTS,
      {
        segment: `CASE WHEN lifetime_value_usd >= 900 THEN 'vip' WHEN lifetime_orders >= 5 THEN 'loyal' WHEN last_order_at < ${at} - interval '6 days' THEN 'at_risk'
                  WHEN signed_up_at > ${at} - interval '90 days' THEN 'new' ELSE 'active' END`,
        updated_at: `${at} + interval '3 hours 2 minutes'`,
      },
      'analytics.dim_customers',
    ),
    'DROP TABLE gen;',
    'ANALYZE;',
  ].join('\n');
}

const SSL_REQUEST = 80_877_103;
const GSSENC_REQUEST = 80_877_104;
const CANCEL_REQUEST = 80_877_102;
const IDLE_MS = 2 * MIN;

function frame(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const STARTUP_REPLY = Buffer.concat([
  frame('R', int32(0)),
  ...Object.entries({
    server_version: '17.5',
    server_encoding: 'UTF8',
    client_encoding: 'UTF8',
    standard_conforming_strings: 'on',
    DateStyle: 'ISO, MDY',
    integer_datetimes: 'on',
    TimeZone: 'UTC',
  }).map(([k, v]) => frame('S', Buffer.from(`${k}\0${v}\0`))),
  frame('K', Buffer.concat([int32(1), int32(1)])),
  frame('Z', Buffer.from('I')),
]);
/** Sent for a client that went away: end any extended-protocol batch, then roll its transaction back. */
const RESET = new Uint8Array(Buffer.concat([frame('S', Buffer.alloc(0)), frame('Q', Buffer.from('ROLLBACK\0'))]));

/**
 * The demo warehouse: PGlite (Postgres compiled to WebAssembly, in this process) behind a minimal
 * Postgres wire-protocol listener on 127.0.0.1, so the real warehouse code (node-postgres, read-only
 * transactions, information_schema) runs against it. Accepts any user and password. PGlite has a
 * single backend: a client holds it from its first query until it disconnects (checks and snapshots
 * use short-lived connections) and its transaction is rolled back then.
 */
class DemoWarehouse {
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private boot: Promise<PGlite> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly sql: string) {}

  /** Boots PGlite and loads the data (once). */
  ready(): Promise<PGlite> {
    if (this.closed) return Promise.reject(new Error('The demo warehouse is closed'));
    this.boot ??= (async () => {
      const db = await PGlite.create();
      try {
        await db.exec(this.sql);
      } catch (err) {
        await db.close().catch(() => undefined);
        throw err;
      }
      return db;
    })();
    return this.boot;
  }

  async listen(): Promise<number> {
    const server = net.createServer((sock) => this.serve(sock));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', () => undefined);
    return (server.address() as net.AddressInfo).port;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await this.boot?.then((db) => db.close()).catch(() => undefined);
  }

  /** Waits for the backend; resolves with the function that hands it to the next client. */
  private acquire(): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const prev = this.queue;
    this.queue = prev.then(() => held);
    return prev.then(() => release);
  }

  private serve(sock: net.Socket): void {
    if (this.closed) {
      sock.destroy();
      return;
    }
    this.sockets.add(sock);
    sock.setNoDelay(true);
    sock.setTimeout(IDLE_MS, () => sock.destroy());
    sock.on('error', () => undefined);
    let buf: Buffer = Buffer.alloc(0);
    let started = false;
    let gone = false;
    let release: (() => void) | null = null;
    let chain = Promise.resolve();
    const enqueue = (task: () => Promise<void>) => {
      chain = chain.then(task).catch(() => {
        sock.destroy();
      });
    };
    sock.on('close', () => {
      gone = true;
      this.sockets.delete(sock);
      enqueue(async () => {
        const held = release;
        release = null;
        if (!held) return;
        try {
          const db = await this.boot?.catch(() => null);
          await db?.execProtocolRaw(RESET).catch(() => undefined);
        } finally {
          held();
        }
      });
    });
    sock.on('data', (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      enqueue(async () => {
        while (!started) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          if (len < 8 || len > 10_000) {
            sock.destroy();
            return;
          }
          if (buf.length < len) return;
          const code = buf.readInt32BE(4);
          buf = buf.subarray(len);
          if (code === SSL_REQUEST || code === GSSENC_REQUEST) {
            sock.write('N');
            continue;
          }
          if (code === CANCEL_REQUEST) {
            sock.end();
            return;
          }
          started = true;
          sock.write(STARTUP_REPLY);
        }
        const messages: Buffer[] = [];
        let off = 0;
        let terminate = false;
        while (buf.length - off >= 5) {
          const len = buf.readInt32BE(off + 1);
          if (len < 4) {
            sock.destroy();
            return;
          }
          if (buf.length - off < len + 1) break;
          if (buf[off] === 0x58) {
            // Terminate ('X')
            terminate = true;
            off = buf.length;
            break;
          }
          messages.push(buf.subarray(off, off + len + 1));
          off += len + 1;
        }
        buf = buf.subarray(off);
        if (messages.length) {
          if (!release) {
            release = await this.acquire();
            if (gone) return; // the close task hands the backend on
          }
          const db = await this.ready();
          const reply = await db.execProtocolRaw(new Uint8Array(Buffer.concat(messages)));
          if (reply.length && !sock.destroyed) sock.write(Buffer.from(reply));
        }
        if (terminate) sock.end();
      });
    });
  }
}

// ------------------------------------------------------------------------------------ the seed

export const seed: DemoSeed = async (kit) => {
  const { ctx } = kit;
  const now = Date.now();
  // Today's run of the nightly DAG started 6 hours ago (on the hour).
  const anchor = Math.floor(now / HOUR) * HOUR - 6 * HOUR;
  const cron = `0 ${new Date(anchor).getUTCHours()} * * *`;
  const fail = (what: string, err: unknown) => kit.log(`Data observability demo: ${what} failed: ${errorMessage(err)}`);

  try {
    const res = await ingestOpenLineage(ctx, buildEvents(anchor, cron), now);
    if (res.rejected) kit.log(`Data observability demo: ${res.rejected} OpenLineage events were rejected (${res.errors?.[0] ?? 'no reason'})`);
    await afterIngest(ctx, res.touched);
  } catch (err) {
    fail('ingesting the pipeline history', err);
  }

  let serviceId: string | null = kit.story.services.payments || null;
  try {
    const services = await kit.api<Array<{ id: string; name: string }>>('GET', '/services');
    serviceId = services.find((s) => s.name === 'Infrastructure')?.id ?? serviceId;
  } catch (err) {
    fail('listing the services', err);
  }
  const channelIds = kit.story.opsChannelId ? [kit.story.opsChannelId] : [];
  let monitors = 0;
  for (const body of monitorBodies(cron, serviceId, channelIds)) {
    try {
      await kit.api('POST', '/data/monitors', body);
      monitors++;
    } catch (err) {
      fail(`creating the monitor "${body.name}"`, err);
    }
  }

  const warehouse = new DemoWarehouse(warehouseSql(anchor));
  let connectionId: string | null = null;
  let checks = 0;
  try {
    const port = await warehouse.listen();
    const { connection } = await kit.api<{ connection: { id: string } }>('POST', '/data/connections', {
      name: 'Acme warehouse',
      kind: 'postgres',
      host: '127.0.0.1',
      port,
      database: 'acme',
      user: 'opsvorn_readonly',
      password: 'demo-readonly',
      ssl: 'disable',
      namespace: WH,
      schemas: SCHEMAS,
      snapshotEveryMinutes: 360,
    });
    connectionId = connection.id;
    for (const [i, def] of checkDefs(anchor).entries()) {
      try {
        const { check } = await kit.api<{ check: { id: string } }>('POST', '/data/checks', {
          connectionId,
          name: def.name,
          type: def.type,
          table: def.table ?? '',
          column: def.column ?? '',
          sql: def.sql ?? '',
          op: def.op,
          threshold: def.threshold,
          everyMinutes: CHECK_EVERY_MINUTES,
          enabled: true,
          severity: def.severity,
          serviceId: def.pages ? serviceId : null,
          channelIds,
        });
        await backfillCheck(ctx, check.id, def, i * 13, now);
        checks++;
      } catch (err) {
        fail(`creating the warehouse check "${def.name}"`, err);
      }
    }
  } catch (err) {
    fail('setting up the demo warehouse', err);
  }

  return {
    lines: [
      `Data jobs:    daily_orders_etl failed today (a dropped shop column broke stg_orders); ${monitors} monitors, ${checks} warehouse checks (/data-observability)`,
    ],
    start() {
      if (!connectionId) return;
      const id = connectionId;
      warehouse.ready().catch(async (err) => {
        fail('starting the demo warehouse', err);
        await ctx.db.update(dataobsChecks).set({ enabled: false }).where(eq(dataobsChecks.connectionId, id)).catch(() => undefined);
        await ctx.db.update(dataobsConnections).set({ snapshotEveryMinutes: 0 }).where(eq(dataobsConnections.id, id)).catch(() => undefined);
      });
    },
    stop: () => warehouse.close(),
  };
};
