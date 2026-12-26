// Demo data of the live debugger (/debugger), three points at running code of the Acme shop:
//   - before Grace opened web-frontend #2836 she asked the product page which products have no price
//     ("Cannot read properties of undefined (reading 'price')", since 1.43.0). Every record belongs to
//     a simulated trace with that error: decorateTrace sees them before they are stored.
//   - Katherine measures how many words people search for, one value per search
//   - a point of Ada that ended three days ago
// Records and states take the same way as those of the SDKs, except for the HTTP request.
import { sql } from 'drizzle-orm';
import { debuggerProbes } from '../src/db/schema';
import type { ProbeFrame, ProbeSourceLine, ProbeValue } from '../src/shared/debugger';
import { heartbeat, saveSnapshots, saveStatus } from '../src/telemetry/debugger/intake';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import type { DemoSeed } from './demo-kit';
import { createShop, DAY, ENV, HOUR, MINUTE, Random, seeded, type Pod, type Service, type SimTrace } from './demo-shop';

const source = (first: number, text: string): ProbeSourceLine[] =>
  text
    .replace(/^\n|\n$/g, '')
    .split('\n')
    .map((line, i) => ({ line: first + i, text: line }));

const PRICE_TSX = source(
  1,
  `
import { formatPrice } from '../lib/money';
import { useShopper } from '../lib/shopper';

export function ProductPrice({ product }: { product: Product }) {
  const { locale, lastSize } = useShopper();
  // Start with the size the shopper bought last.
  const size = lastSize ?? product.variants[0].size;
  const variant = product.variants.find((v) => v.size === size);
  const amount = formatPrice(variant, locale);
  return (
    <p className="price" data-size={size}>
      {amount}
    </p>
  );
}
`,
);

const ELASTIC_PY = source(
  50,
  `
    def query(self, term, filters=None):
        words = term.split()
        q = {
            "bool": {
                "must": [{"match": {"name": {"query": term, "operator": "and"}}}],
                "filter": [{"term": {k: v}} for k, v in (filters or {}).items()],
            }
        }
        resp = self.client.search(index="products", query=q, size=24)
        return [Hit(h) for h in resp["hits"]["hits"]]
`,
);

const PRICE_STACK: ProbeFrame[] = [
  { function: 'ProductPrice', file: '/app/src/components/ProductPrice.tsx', line: 9 },
  { function: 'renderWithHooks', file: '/app/node_modules/react-dom/cjs/react-dom-server.node.production.js', line: 4112, library: true },
  { function: 'renderElement', file: '/app/node_modules/react-dom/cjs/react-dom-server.node.production.js', line: 4290, library: true },
  { function: 'ProductPage', file: '/app/src/pages/products/[id].tsx', line: 41 },
];

/** Name, price and the sizes it is made in, by the last four digits of the product's number. */
const PRODUCTS: Record<number, [name: string, price: number, sizes: string[]]> = {
  8812: ['Storm Shell Jacket', 189, ['S', 'M', 'L', 'XL']],
  1204: ['Merino Base Layer Crew', 79, ['S', 'M', 'L']],
  3371: ['Trail Runner 2', 129, ['41', '42', '43', '44']],
  4410: ['Down Vest', 149, ['M', 'L', 'XL']],
  5099: ['Merino Hiking Socks', 19, ['39-42', '43-46']],
  6123: ['Waterproof Gaiters', 45, ['S/M', 'L/XL']],
  7001: ['Alpine Glove Liner', 29, ['S', 'M', 'L']],
  9930: ['Ridge Daypack 24L', 98, ['24 l']],
  1042: ['Headlamp 400', 55, ['one size']],
  2207: ['Trekking Poles', 84, ['110-130', '120-140']],
};

const str = (value: string): ProbeValue => ({ type: 'string', value });
const num = (value: number): ProbeValue => ({ type: 'number', value: String(value) });
const obj = (fields: Record<string, ProbeValue>): ProbeValue => ({ type: 'Object', fields });

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const seed: DemoSeed = async (kit) => {
  const { ctx, start } = kit;
  const { ada, grace, katherine } = kit.story.people;
  const shop = createShop(start);
  const { frontend, search } = shop.services;
  const random = new Random(seeded(0xdeb6));

  const add = async (by: { id: string }, at: number, lasts: number, probe: Omit<typeof debuggerProbes.$inferInsert, 'expiresAt'>): Promise<string> => {
    const [row] = await ctx.db
      .insert(debuggerProbes)
      .values({ env: ENV, ...probe, createdBy: by.id, createdAt: new Date(at), updatedAt: new Date(at), expiresAt: new Date(at + lasts) })
      .returning({ id: debuggerProbes.id });
    return row!.id;
  };
  const asked = start - 125 * MINUTE;
  const price = await add(grace, asked, 8 * HOUR, {
    name: 'Products without a price',
    kind: 'log',
    service: frontend.name,
    file: 'src/components/ProductPrice.tsx',
    line: 9,
    condition: 'variant == null',
    message: '{product.name} ({product.id}) is not made in size {size}',
    capture: true,
  });
  const measured = start - 27 * HOUR;
  const words = await add(katherine, measured, 7 * DAY, {
    name: 'Words per search',
    kind: 'metric',
    service: search.name,
    file: 'search/backends/elastic.py',
    line: 58,
    metric: { name: 'search.words', type: 'distribution', value: 'len(words)' },
  });
  const past = start - 3 * DAY - 2 * HOUR;
  const nothing = await add(ada, past, HOUR, {
    name: 'Searches that find nothing',
    kind: 'log',
    service: search.name,
    file: 'search/views.py',
    line: 32,
    condition: 'len(hits) == 0',
    message: '"{term}" found nothing',
  });

  const process = (service: Service, pod: Pod, at = Date.now()) => ({
    service: service.name,
    env: ENV,
    version: shop.versionAt(service, at),
    host: pod.name,
    language: service === search ? 'python' : 'node',
    instance: `${pod.name}:1`,
  });

  const terms = ['waterproof socks', 'gift card 25', 'kids headlamp', 'boots size 48', 'snow shoes', 'tent pegs titanium', 'dog jacket', 'gps watch', 'climbing rope 60m'];
  for (const [i, term] of terms.entries()) {
    const at = past + 4 * MINUTE + i * 6 * MINUTE;
    const from = process(search, search.pods[i % search.pods.length]!, at);
    await saveSnapshots(ctx, { ...from, snapshots: [{ probe: nothing, revision: 1, at, message: `"${term}" found nothing` }] }, at);
  }
  await ctx.db.execute(sql`update ${debuggerProbes} set hits = ${terms.length} where id = ${nothing}`);

  // ---- what the processes see from then on

  const failed: SimTrace[] = [];
  let samples: MetricSampleInput[] = [];
  const hits = new Map<string, number>();

  const visit = (trace: SimTrace) => {
    const [root] = trace.spans;
    if (trace.flow === 'product' && root?.exception?.type === 'TypeError' && trace.startMs > asked) failed.push(trace);
    if (trace.searchTerm === undefined || trace.startMs < measured) return;
    const pod = trace.spans.find((s) => s.service.name === search.name)?.pod;
    if (!pod) return;
    hits.set(pod.name, (hits.get(pod.name) ?? 0) + 1);
    samples.push({
      name: 'search.words',
      kind: 'distribution',
      timestamp: trace.startMs,
      value: 0,
      observations: [trace.searchTerm.split(' ').length],
      tags: { service: search.name, env: ENV, host: pod.name },
    });
  };

  const record = async (trace: SimTrace) => {
    const root = trace.spans[0]!;
    const id = trace.productId!;
    const [name, cost, made] = PRODUCTS[id % 10_000] ?? ['Rain Hat', 39, ['M', 'L']];
    const size = made.includes('M') ? (random.chance(0.5) ? 'XS' : 'XXL') : made.includes('42') ? '40' : 'M';
    const variants = made.map((s, i) => obj({ sku: str(`${id}-${i + 1}`), size: str(s), stock: num(random.int(3, 80)), price: obj({ amount: num(cost), currency: str('USD') }) }));
    hits.set(root.pod.name, (hits.get(root.pod.name) ?? 0) + 1);
    await saveSnapshots(ctx, {
      ...process(root.service, root.pod, trace.startMs),
      version: root.version,
      snapshots: [
        {
          probe: price,
          revision: 1,
          at: root.startMs + root.durationMs * 0.8,
          message: `${name} (${id}) is not made in size ${size}`,
          trace: trace.traceId,
          span: root.spanId,
          variables: {
            product: obj({ id: num(id), name: str(name), variants: { type: 'Array', items: variants } }),
            locale: str('en-US'),
            lastSize: str(size),
            size: str(size),
            variant: { type: 'undefined', value: 'undefined' },
          },
          stack: PRICE_STACK,
        },
      ],
    });
  };

  const report = async () => {
    for (const trace of failed.splice(0)) await record(trace);
    if (samples.length) {
      const batch = samples;
      samples = [];
      await ingestMetrics(ctx, batch, { maxPastMs: 2 * DAY });
    }
    for (const [service, probe, file, line, code] of [
      [frontend, price, '/app/src/components/ProductPrice.tsx', 9, PRICE_TSX],
      [search, words, '/app/search/backends/elastic.py', 58, ELASTIC_PY],
    ] as const) {
      for (const pod of service.pods) {
        const from = process(service, pod);
        await heartbeat(ctx, { ...from, sdk_version: '0.2.0' });
        await saveStatus(ctx, { ...from, probes: [{ id: probe, revision: 1, state: 'installed', message: null, file, line, source: [...code], hits: hits.get(pod.name) ?? 0, dropped: 0 }] });
      }
    }
  };

  await report();
  let timer: NodeJS.Timeout | undefined;
  let busy: Promise<void> | undefined;
  return {
    lines: ['Debugger:     log points and metrics in running code of web-frontend and search (/debugger)'],
    decorateTrace: visit,
    start() {
      let told = false;
      timer = setInterval(() => {
        busy ??= report()
          .catch((err: unknown) => {
            if (!told) kit.log(`Live debugger demo feed failed: ${errorMessage(err)}`);
            told = true;
          })
          .finally(() => (busy = undefined));
      }, 5000);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await busy;
    },
  };
};
