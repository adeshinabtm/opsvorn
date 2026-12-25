/**
 * Demo notebooks, written by the people of the demo story:
 *
 * - "Postmortem: INC-n Slow search results" (Grace): the review of last week's search incident,
 *   written over two days in five versions. Its graphs, logs and traces are frozen in snapshots
 *   (the raw data is long gone), Alan answered a comment thread on it, Katherine's question to Ada
 *   is still open, it has a public link and the incident's timeline links to it.
 * - "Investigation: Stripe charge timeouts" (Katherine): started from the team's "Payment
 *   processor outage" template for the live card payments incident, and updated as she went.
 * - "Weekly review: Checkout" (Grace): three weeks of notes, mailed to the team every Monday.
 * - "On-call handoff: platform primary" (Alan to Ada).
 * - The "Payment processor outage" team template (Katherine).
 *
 * Notebooks are written through the notebook store, then moved back to when each step happened.
 * The postmortem's numbers come from a simulation of that morning's search traffic, so its text
 * and its snapshots agree.
 */
import { and, eq } from 'drizzle-orm';
import { changeEvents, incidents, notebookComments, notebookReports, notebookShares, notebookVersions, notebooks } from '../src/db/schema';
import { addNote } from '../src/engine/incident-activity';
import { keyOf, type IncidentRow } from '../src/engine/incident-core';
import { errorMessage } from '../src/lib/util';
import { saveReport } from '../src/notebooks/report';
import { loadIncidentData } from '../src/notebooks/resolve';
import { createShare } from '../src/notebooks/share';
import { contentOf, createNotebook, loadRow, recordView, saveNotebook, setFavorite, type NotebookRow } from '../src/notebooks/store';
import { asTemplate, builtinNotebook, instantiate, templateService } from '../src/notebooks/templates';
import { parseNotebook, type ParsedNotebook } from '../src/notebooks/validate';
import type { ApmSpan } from '../src/shared/apm';
import type { LogEntry } from '../src/shared/logs';
import type { Cell, CellOf, CellSnapshot, NotebookIncident, NotebookInput } from '../src/shared/notebooks';
import type { QueryResponse } from '../src/shared/query';
import { listChangeEvents, writeChangeEvent } from '../src/telemetry/insights/events';
import { logFingerprint } from '../src/telemetry/logs/fingerprint';
import { fingerprintError } from '../src/telemetry/traces/errors';
import type { DemoKit, DemoSeed } from './demo-kit';
import { createShop, DAY, HOUR, MINUTE, Random, seeded, storyFor, type Pod, type Shop } from './demo-shop';

type Ctx = DemoKit['ctx'];
interface Person {
  id: string;
  name: string;
}
type People = Record<'ada' | 'grace' | 'alan' | 'katherine', Person>;

/** Minutes in a day, for times written as P(days * D + minutes). */
const D = 24 * 60;

const iso = (t: number) => new Date(t).toISOString();
const hhmm = (t: number) => iso(t).slice(11, 16);
const longDate = (t: number) => new Date(t).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const int = (n: number) => Math.round(n).toLocaleString('en-US');
const fmtMs = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
function fmtSpan(ms: number): string {
  const minutes = Math.round(ms / MINUTE);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
}

// ------------------------------------------------------------------ notebook helpers

/** Moves the notebook's latest version (and the notebook's own timestamps) to `at`. */
async function backdate(ctx: Ctx, row: NotebookRow, at: number, created = false): Promise<void> {
  const when = new Date(at);
  await ctx.db
    .update(notebookVersions)
    .set({ createdAt: when, updatedAt: when })
    .where(and(eq(notebookVersions.notebookId, row.id), eq(notebookVersions.version, row.version)));
  await ctx.db
    .update(notebooks)
    .set(created ? { createdAt: when, updatedAt: when } : { updatedAt: when })
    .where(eq(notebooks.id, row.id));
}

async function create(ctx: Ctx, content: ParsedNotebook, at: number, opts: Parameters<typeof createNotebook>[2]): Promise<NotebookRow> {
  const row = await createNotebook(ctx, content, opts);
  await backdate(ctx, row, at, true);
  return row;
}

/** Saves a new version made by `by` at `at`. */
async function edit(ctx: Ctx, id: string, by: Person, at: number, mutate: (c: ParsedNotebook) => void, summary?: string): Promise<NotebookRow> {
  const row = await loadRow(ctx, id);
  const content: ParsedNotebook = { ...structuredClone(contentOf(row)), description: row.description };
  mutate(content);
  const saved = await saveNotebook(ctx, id, parseNotebook(content), { actorId: by.id, basedOn: null, summary });
  if (!saved) throw new Error('the notebook is gone');
  if (saved.version !== row.version) await backdate(ctx, saved, at);
  return saved;
}

function byTitle(c: NotebookInput, title: string): Cell {
  const cell = c.cells.find((x) => x.title === title);
  if (!cell) throw new Error(`no cell titled "${title}"`);
  return cell;
}

/** The first Markdown cell whose text starts with `prefix`. */
function markdown(c: NotebookInput, prefix: string): CellOf<'markdown'> {
  const cell = c.cells.find((x): x is CellOf<'markdown'> => x.type === 'markdown' && x.options.text.trimStart().startsWith(prefix));
  if (!cell) throw new Error(`no Markdown cell starting with "${prefix}"`);
  return cell;
}

function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`"${from}" is not in the cell`);
  return text.replace(from, to);
}

async function cellIds(ctx: Ctx, id: string): Promise<NotebookInput> {
  return contentOf(await loadRow(ctx, id));
}

type CommentId = (typeof notebookComments.$inferSelect)['id'];

async function comment(
  ctx: Ctx,
  notebookId: string,
  o: { cell: string | null; by: Person; at: number; body: string; mentions?: Person[]; parent?: CommentId },
): Promise<CommentId> {
  const when = new Date(o.at);
  const [row] = await ctx.db
    .insert(notebookComments)
    .values({
      notebookId,
      cellId: o.cell,
      parentId: o.parent ?? null,
      body: o.body,
      mentions: (o.mentions ?? []).map((p) => p.id),
      authorId: o.by.id,
      createdAt: when,
      updatedAt: when,
    })
    .returning({ id: notebookComments.id });
  return row!.id;
}

async function resolveThread(ctx: Ctx, id: CommentId, by: Person, at: number): Promise<void> {
  await ctx.db.update(notebookComments).set({ resolvedAt: new Date(at), resolvedById: by.id }).where(eq(notebookComments.id, id));
}

// ------------------------------------------------------------------ incidents

async function incidentByTitle(ctx: Ctx, title: string): Promise<IncidentRow> {
  const [row] = await ctx.db.select().from(incidents).where(eq(incidents.title, title)).limit(1);
  if (!row) throw new Error(`the "${title}" incident is missing`);
  return row;
}

async function incidentData(ctx: Ctx, id: string): Promise<NotebookIncident> {
  const inc = await loadIncidentData(ctx, id, null);
  if (typeof inc === 'string') throw new Error(`the incident is ${inc}`);
  return inc;
}

/** The incident as it looked at `t` (later updates and timeline entries removed). */
function asOf(inc: NotebookIncident, t: number): NotebookIncident {
  return { ...inc, updates: inc.updates.filter((u) => Date.parse(u.at) <= t), timeline: inc.timeline.filter((e) => Date.parse(e.at) <= t) };
}

/** Pins the notebook on the incident's timeline without making the incident look recently updated. */
async function pinOnIncident(kit: DemoKit, row: IncidentRow, notebookId: string, title: string, by: Person, at: number): Promise<void> {
  await addNote(kit.ctx, row, { type: 'link', url: `${kit.baseUrl}/notebooks/${notebookId}`, title, kind: 'other', at: new Date(at) }, { userId: by.id, name: by.name, via: 'web' });
  await kit.ctx.db.update(incidents).set({ updatedAt: row.updatedAt }).where(eq(incidents.id, row.id));
}

// ------------------------------------------------------------------ the search incident, simulated

/** The postmortem's window in minutes from the declaration (the template's: 30 minutes either side of the impact). */
const FROM_M = -42;
const TO_M = 63;
const STATEMENT_TIMEOUT = 8000;
const CATEGORIES = ['rain-jackets', 'trail-running-shoes', 'daypacks', 'merino-socks', 'headlamps', 'tents', 'water-bottles', 'down-vests', 'gaiters', 'trekking-poles', 'sleeping-bags', 'camp-stoves'];

interface Failure {
  at: number;
  ms: number;
  slug: string;
  kind: 'QueryCanceled' | 'PoolTimeout';
  pod: Pod;
  traceId: string;
  spanId: string;
}

interface SearchSim {
  version: string;
  errorRate: Array<[number, number | null]>;
  p95: Array<[number, number | null]>;
  count: Array<[number, number | null]>;
  failures: Failure[];
  /** Minutes -12..32 (the incident's impact). */
  impact: { total: number; failed: number; timeouts: number; pool: number; categoryP50: number; categoryP95: number };
  /** Category pages once the index was back. */
  fixedP95: number;
  /** Share of searches lost during the impact, against the usual traffic for the time of day. */
  drop: number;
  /** Search p95 over the first five minutes of the window, and over the five minutes before the impact. */
  p95Early: number;
  p95Late: number;
  /** When a page on p95 above 1 s (averaged over 10 minutes, like the "Search p95 latency" monitor) would have fired. */
  pageAt: number | null;
}

function quantile(xs: number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]!;
}

/** Median and spread of category page latency, minute `m` from the declaration. */
function categoryLatency(m: number, wobble: number): [number, number] {
  if (m < -12) return [Math.max(400, 400 + (535 * (m + 42)) / 29), 0.35];
  if (m === -12) return [1700, 0.3];
  if (m === -11) return [2700, 0.3];
  if (m === -10) return [3500, 0.3];
  if (m <= 30) return [3700 * wobble, 0.3];
  if (m === 31) return [1600, 0.35];
  if (m === 32) return [280, 0.4];
  return [95, 0.4];
}

/**
 * Search traffic around the incident: 40% of searches are category pages, which lost their index
 * overnight. They got slower as traffic grew, then (from minute -12) queued for database
 * connections until the index was rebuilt at minute 31.
 */
function simulateSearch(shop: Shop, p0: number): SearchSim {
  const rand = new Random(seeded(4207));
  const search = shop.services.search;
  const P = (m: number) => p0 + m * MINUTE;
  const errorRate: SearchSim['errorRate'] = [];
  const p95: SearchSim['p95'] = [];
  const count: SearchSim['count'] = [];
  const failures: Failure[] = [];
  const all = new Map<number, number[]>();
  const category = new Map<number, number[]>();
  let usualDuringImpact = 0;
  let actualDuringImpact = 0;
  const impact = { total: 0, failed: 0, timeouts: 0, pool: 0 };
  for (let m = FROM_M; m < TO_M; m++) {
    const t = P(m);
    const usual = shop.traffic(t) * 0.2 * 60;
    const factor = m >= -12 && m <= 30 ? 0.85 : m >= 31 && m <= 40 ? 1.1 : 1;
    const n = rand.poisson(usual * factor);
    const [median, spread] = categoryLatency(m, rand.between(0.9, 1.1));
    const lats: number[] = [];
    const cats: number[] = [];
    let failed = 0;
    for (let i = 0; i < n; i++) {
      const at = t + rand.between(0, MINUTE);
      if (rand.chance(0.6)) {
        lats.push(rand.lat(95, 0.45));
        continue;
      }
      let ms = rand.lat(median, spread);
      let kind: Failure['kind'] | null = null;
      if (ms > STATEMENT_TIMEOUT) {
        kind = 'QueryCanceled';
        ms = STATEMENT_TIMEOUT + rand.between(0, 10);
      } else if (m >= -12 && m <= 30 && rand.chance(0.03)) {
        kind = 'PoolTimeout';
        ms = 5000 + rand.between(0, 15);
      }
      lats.push(ms);
      cats.push(ms);
      if (kind) {
        failed++;
        failures.push({ at, ms, slug: rand.pick(CATEGORIES), kind, pod: rand.pick(search.pods), traceId: rand.hex(32), spanId: rand.hex(16) });
        if (m >= -12 && m <= 32) impact[kind === 'QueryCanceled' ? 'timeouts' : 'pool']++;
      }
    }
    all.set(m, lats);
    category.set(m, cats);
    errorRate.push([t, n ? (failed / n) * 100 : null]);
    p95.push([t, n ? quantile(lats, 0.95) : null]);
    count.push([t, n]);
    if (m >= -12 && m <= 32) {
      usualDuringImpact += usual;
      actualDuringImpact += n;
      impact.total += n;
      impact.failed += failed;
    }
  }
  const pool = (from: number, to: number, src: Map<number, number[]>) => {
    const out: number[] = [];
    for (let m = from; m <= to; m++) out.push(...(src.get(m) ?? []));
    return out;
  };
  const during = pool(-12, 30, category);
  let pageAt: number | null = null;
  for (let m = FROM_M + 9; m < TO_M && pageAt === null; m++) {
    const window = p95.slice(m - 9 - FROM_M, m + 1 - FROM_M).map(([, v]) => v ?? 0);
    if (window.reduce((a, b) => a + b, 0) / window.length > 1000) pageAt = m + 1;
  }
  return {
    version: shop.versionAt(search, p0),
    errorRate,
    p95,
    count,
    failures,
    impact: { ...impact, categoryP50: quantile(during, 0.5), categoryP95: quantile(during, 0.95) },
    fixedP95: quantile(pool(33, TO_M - 1, category), 0.95),
    drop: usualDuringImpact ? 1 - actualDuringImpact / usualDuringImpact : 0,
    p95Early: quantile(pool(FROM_M, FROM_M + 4, all), 0.95),
    p95Late: quantile(pool(-17, -13, all), 0.95),
    pageAt,
  };
}

const SQL_BY_CATEGORY = 'SELECT id, name, price_cents, thumbnail_url FROM products WHERE category_id = $1 ORDER BY updated_at DESC LIMIT 48';

const FAILURE_KINDS = {
  QueryCanceled: {
    type: 'psycopg.errors.QueryCanceled',
    message: 'canceling statement due to statement timeout',
    status: 500,
    stack: [
      'Traceback (most recent call last):',
      '  File "/app/search/views.py", line 88, in category_listing',
      '    products = backend.by_category(category, sort=sort, limit=48)',
      '  File "/app/search/backends/postgres.py", line 141, in by_category',
      '    cur.execute(BY_CATEGORY_SQL, (category_id,))',
      '  File "/usr/local/lib/python3.12/site-packages/psycopg/cursor.py", line 732, in execute',
      '    raise ex.with_traceback(None)',
      'psycopg.errors.QueryCanceled: canceling statement due to statement timeout',
    ].join('\n'),
  },
  PoolTimeout: {
    type: 'psycopg_pool.PoolTimeout',
    message: "couldn't get a connection after 5.00 sec",
    status: 503,
    stack: [
      'Traceback (most recent call last):',
      '  File "/app/search/views.py", line 88, in category_listing',
      '    products = backend.by_category(category, sort=sort, limit=48)',
      '  File "/app/search/backends/postgres.py", line 139, in by_category',
      '    with self.pool.connection(timeout=5.0) as conn:',
      '  File "/usr/local/lib/python3.12/contextlib.py", line 137, in __enter__',
      '    return next(self.gen)',
      '  File "/usr/local/lib/python3.12/site-packages/psycopg_pool/pool.py", line 170, in connection',
      '    conn = self.getconn(timeout=timeout)',
      '  File "/usr/local/lib/python3.12/site-packages/psycopg_pool/pool.py", line 204, in getconn',
      '    raise PoolTimeout(',
      "psycopg_pool.PoolTimeout: couldn't get a connection after 5.00 sec",
    ].join('\n'),
  },
} as const;

function failureLog(f: Failure, version: string, n: number): LogEntry {
  const k = FAILURE_KINDS[f.kind];
  const message = `Category listing failed after ${Math.round(f.ms)}ms: ${f.kind}: ${k.message} (category=${f.slug})`;
  return {
    id: String(7_310_000_000 + n),
    timestamp: iso(f.at + f.ms),
    status: 'error',
    service: 'search',
    host: f.pod.host.name,
    source: 'python',
    env: 'prod',
    message,
    attributes: {
      'code.namespace': 'search.views',
      'code.function': 'category_listing',
      'db.system': 'postgresql',
      'db.name': 'shop',
      'server.address': 'pg-replica.shop.internal',
      'db.statement': SQL_BY_CATEGORY,
      'http.route': '/search',
      'url.path': `/search?category=${f.slug}&sort=newest`,
      'http.response.status_code': k.status,
      'exception.type': k.type,
      'exception.message': k.message,
      'exception.stacktrace': k.stack,
    },
    tags: {
      'k8s.cluster.name': 'shop-prod',
      'k8s.namespace.name': 'shop',
      'k8s.pod.name': f.pod.name,
      'cloud.availability_zone': f.pod.host.zone,
      version,
    },
    traceId: f.traceId,
    spanId: f.spanId,
    fingerprint: logFingerprint(message, 'search'),
  };
}

function failureSpan(f: Failure, version: string): ApmSpan {
  const k = FAILURE_KINDS[f.kind];
  return {
    traceId: f.traceId,
    spanId: f.spanId,
    parentSpanId: null,
    service: 'search',
    name: 'GET /search',
    resource: 'GET /search',
    kind: 'server',
    start: f.at,
    durationMs: f.ms,
    status: 'error',
    statusMessage: `${k.type}: ${k.message}`,
    env: 'prod',
    host: f.pod.host.name,
    version,
    httpStatus: k.status,
    peerService: null,
    isEntry: true,
    errorFingerprint: fingerprintError({ service: 'search', type: k.type, message: k.message, stack: k.stack, resource: 'GET /search' }).fingerprint,
  };
}

function queryResponse(from: number, to: number, label: string, group: Record<string, string>, points: Array<[number, number | null]>, unit?: string): QueryResponse {
  return { series: [{ query: 'a', group, label, points, ...(unit ? { unit } : {}) }], from, to, step: MINUTE, warnings: [] };
}

// ------------------------------------------------------------------ the search postmortem

function impactText(sim: SearchSim, impactFrom: number, impactTo: number): string {
  const i = sim.impact;
  return [
    '## Impact',
    '',
    `- For ${fmtSpan(impactTo - impactFrom)}, from ${hhmm(impactFrom)} to ${hhmm(impactTo)} UTC, category pages on the storefront took ${fmtMs(i.categoryP50)} at the median and ${fmtMs(i.categoryP95)} at p95, against ${fmtMs(sim.fixedP95)} once the index was back. Text searches were not affected.`,
    `- ${int(i.failed)} of ${int(i.total)} search requests failed (${((i.failed / Math.max(1, i.total)) * 100).toFixed(1)}%): ${int(i.timeouts)} hit the 8 s statement timeout and ${int(i.pool)} gave up waiting for a database connection. Those customers saw an error instead of the product grid.`,
    `- About ${Math.round(sim.drop * 100)}% fewer searches than usual for the time of day: people stopped browsing.`,
    '- No SLO covers search latency, so none of this spent error budget.',
  ].join('\n');
}

function rootCauseText(o: { rootCause: string; alan: string; failedPct: string; detectedAfter: number; statusPage: string | null; extra: string[] }): string {
  return [
    '## Root cause',
    '',
    o.rootCause.trim(),
    '',
    '## Contributing factors',
    '',
    '- Migration 0042 rebuilt the `products` table by hand (copy and swap) and recreated only the primary key. Nothing compares the indexes production queries use before and after a migration, so the missing `products_category_updated_idx` went unnoticed until traffic picked up.',
    `- We paged on search errors only. Most category pages were slow rather than failing (${o.failedPct} of search requests failed), so nothing paged until the storefront synthetic check failed.`,
    '- Category pages have no timeout of their own below the 8 s statement timeout. Slow queries held on to their pool connections, so other requests queued and 3% of category requests failed waiting for one.',
    ...o.extra,
    '',
    '## What went well',
    '',
    `- The storefront synthetic check failed ${fmtSpan(o.detectedAfter)} after the impact started.`,
    `- ${o.alan} had the index rebuilding 13 minutes after we declared.`,
    '- `CREATE INDEX CONCURRENTLY` rebuilt the index without locking the table, so search stayed up during the fix.',
    '',
    '## What went poorly',
    '',
    '- The rebuild took 18 minutes and we had no faster way to bring category pages back, such as serving them from the search cluster.',
    o.statusPage ?? '- The status page kept saying "Investigating" long after we knew the cause.',
    '',
    '## Where we got lucky',
    '',
    '- The migration ran overnight. At peak traffic the connection pool would have run out within minutes.',
  ].join('\n');
}

function actionItems(key: string, p: People, done: [boolean, boolean]): string {
  const link = `[${key}](/incidents/${key})`;
  return [
    '## Action items',
    '',
    '| Action | Owner | Priority | Status | Tracked in |',
    '|---|---|---|---|---|',
    `| Fail CI when a migration drops an index that production queries use | ${p.alan.name} | P1 | Open | ${link} |`,
    `| Page on search p95 latency, not only on errors | ${p.grace.name} | P1 | Done | ${link} |`,
    `| Add category pages to the release load test | ${p.katherine.name} | P2 | Open | ${link} |`,
    `| Add a latency SLO for search | ${p.grace.name} | P2 | Open | |`,
    '',
    `- [${done[0] ? 'x' : ' '}] Review the action items with the owning teams`,
    `- [${done[1] ? 'x' : ' '}] Share this review with stakeholders`,
  ].join('\n');
}

/** How long the public status page said "Investigating", as a "What went poorly" bullet. */
function statusPageBullet(inc: NotebookIncident): string | null {
  const updates = [...inc.updates].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const first = updates[0];
  const next = updates.find((u) => u.status !== 'investigating');
  if (!first || first.status !== 'investigating' || !next) return null;
  return `- The status page said "Investigating" for ${fmtSpan(Date.parse(next.at) - Date.parse(first.at))}, long after we knew the cause.`;
}

async function searchPostmortem(kit: DemoKit, p: People, shop: Shop): Promise<NotebookRow> {
  const { ctx } = kit;
  const row = await incidentByTitle(ctx, 'Slow search results');
  const key = keyOf(row);
  const inc = await incidentData(ctx, row.id);
  if (!inc.impactStartedAt) throw new Error(`${key} has no impact start`);
  const impactFrom = Date.parse(inc.impactStartedAt);
  const p0 = impactFrom + 12 * MINUTE;
  const P = (m: number) => p0 + m * MINUTE;
  const impactTo = inc.impactEndedAt ? Date.parse(inc.impactEndedAt) : P(33);
  const detected = inc.detectedAt ? Date.parse(inc.detectedAt) : P(-9);
  const sim = simulateSearch(shop, p0);

  // What changed: the deploy that shipped the migration, the migration and the rebuild.
  const change = { service: 'search', env: 'prod', source: 'api' };
  // The delivery demo records this deployment (and its event) from Argo CD.
  const [deployed] = await ctx.db
    .select({ id: changeEvents.id })
    .from(changeEvents)
    .where(and(eq(changeEvents.kind, 'deployment'), eq(changeEvents.service, 'search'), eq(changeEvents.version, sim.version)))
    .limit(1);
  if (!deployed) {
    await writeChangeEvent(ctx, {
      ...change,
      source: 'argocd',
      ts: P(-717),
      kind: 'deployment',
      title: `Deployed search ${sim.version} to prod`,
      text: `Argo CD synced \`search\` to \`ghcr.io/acme/search:${sim.version}\` (2/2 pods healthy).\n\n- Products table rebuilt with generated slugs (migration 0042)`,
      version: sim.version,
      author: 'Argo CD',
      dedupKey: 'demo-notebooks:search-deploy',
    });
  }
  await writeChangeEvent(ctx, {
    ...change,
    source: 'alembic',
    ts: P(-715),
    kind: 'infrastructure',
    title: 'Migration 0042 applied to the shop database',
    text: '`alembic upgrade head` ran `0042_products_slugs` on pg-primary-1 in 4 min 12 s. The products table was rebuilt (copy and swap).',
    host: 'pg-primary-1',
    dedupKey: 'demo-notebooks:search-migration',
  });
  await writeChangeEvent(ctx, {
    ...change,
    ts: P(13),
    kind: 'custom',
    title: 'Recreating products_category_updated_idx concurrently',
    text: '`CREATE INDEX CONCURRENTLY products_category_updated_idx ON products (category_id, updated_at DESC);`',
    author: p.alan.name,
    dedupKey: 'demo-notebooks:search-reindex',
  });
  await writeChangeEvent(ctx, {
    ...change,
    ts: P(31),
    kind: 'custom',
    title: 'products_category_updated_idx rebuilt',
    text: 'Built in 18 min; category queries use the index again.',
    alertType: 'success',
    author: p.alan.name,
    dedupKey: 'demo-notebooks:search-reindexed',
  });

  // v1: created from the incident two days later.
  const svc = { ...(await templateService(ctx, kit.story.services.search)), telemetry: 'search' };
  const v1 = builtinNotebook('postmortem', { incident: asOf(inc, P(2 * D + 70)), service: svc, now: P(2 * D + 70) });
  const nb = await create(ctx, v1, P(2 * D + 70), { actorId: p.grace.id, serviceId: svc.id, incidentId: row.id, summary: `Created from ${key}` });
  await pinOnIncident(kit, row, nb.id, 'Postmortem notebook', p.grace, P(2 * D + 70) + 30_000);
  const win = 'from' in v1.time ? v1.time : { from: P(FROM_M), to: P(TO_M) };

  // v2: Grace fills in the impact, the contributing factors and the action items.
  const failedPct = `${((sim.impact.failed / Math.max(1, sim.impact.total)) * 100).toFixed(1)}%`;
  const causes = (extra: string[]) =>
    rootCauseText({ rootCause: inc.rootCause, alan: p.alan.name, failedPct, detectedAfter: detected - impactFrom, statusPage: statusPageBullet(inc), extra });
  await edit(ctx, nb.id, p.grace, P(2 * D + 115), (c) => {
    const head = markdown(c, '# Postmortem');
    head.options.text = swap(head.options.text, '| **Review status** | Draft |', '| **Review status** | In review |');
    markdown(c, '## Impact').options.text = impactText(sim, impactFrom, impactTo);
    markdown(c, '## Root cause').options.text = causes([]);
    markdown(c, '## Action items').options.text = actionItems(key, p, [true, false]);
  });

  // v3: she freezes the telemetry before it ages out.
  const snapAt = P(2 * D + 118);
  const events = { from: impactFrom - 12 * HOUR, to: win.to };
  const changes = await listChangeEvents(ctx, { from: events.from, to: events.to, q: 'service:search', limit: 25 });
  const incident = asOf(await incidentData(ctx, row.id), snapAt);
  const failures = [...sim.failures].sort((a, b) => b.at + b.ms - (a.at + a.ms));
  await edit(
    ctx,
    nb.id,
    p.grace,
    snapAt,
    (c) => {
      const snap = (data: CellSnapshot['data'], range: { from: number; to: number } = win): CellSnapshot => ({ takenAt: iso(snapAt), takenBy: p.grace.name, from: range.from, to: range.to, data });
      const incCell = c.cells.find((x) => x.type === 'incident');
      if (!incCell) throw new Error('no incident cell');
      incCell.snapshot = snap({ kind: 'incident', incident });
      byTitle(c, 'Error rate').snapshot = snap({ kind: 'query', response: queryResponse(win.from, win.to, 'error_rate', {}, sim.errorRate, 'percent') });
      byTitle(c, 'Latency (p95) by service').snapshot = snap({ kind: 'query', response: queryResponse(win.from, win.to, 'service:search', { service: 'search' }, sim.p95, 'millisecond') });
      byTitle(c, 'Requests').snapshot = snap({ kind: 'query', response: queryResponse(win.from, win.to, 'count', {}, sim.count) });
      byTitle(c, 'Error logs').snapshot = snap({ kind: 'logs', logs: failures.slice(0, 50).map((f, i) => failureLog(f, sim.version, failures.length - i)) });
      byTitle(c, 'Failing requests').snapshot = snap({ kind: 'spans', spans: [...sim.failures].sort((a, b) => b.at - a.at).slice(0, 25).map((f) => failureSpan(f, sim.version)) });
      const ev = byTitle(c, 'Changes around the incident');
      ev.time = events;
      ev.snapshot = snap({ kind: 'events', events: changes.events }, events);
    },
    'Snapshot of 7 cells',
  );

  // Grace asks Alan about the slow start; he adds it to the contributing factors (v4) and she resolves the thread.
  const ids = await cellIds(ctx, nb.id);
  const latencyCell = byTitle(ids, 'Latency (p95) by service').id;
  const actionsCell = markdown(ids, '## Action items').id;
  const thread = await comment(ctx, nb.id, {
    cell: latencyCell,
    by: p.grace,
    at: P(2 * D + 120),
    mentions: [p.alan],
    body: `@${p.alan.name} search p95 was already ${fmtMs(sim.p95Early)} at ${hhmm(P(FROM_M))}, half an hour before the impact started, and ${fmtMs(sim.p95Late)} by ${hhmm(P(-13))}. Was that the missing index too? If so it belongs in the contributing factors.`,
  });
  const paged = sim.pageAt !== null && P(sim.pageAt) < detected;
  const pageSentence = paged
    ? `A page on p95 above 1 s, averaged over 10 minutes, would have fired at ${hhmm(P(sim.pageAt!))}: ${fmtSpan(detected - P(sim.pageAt!))} before the synthetic check.`
    : 'Even a page on p95 above 1 s would not have fired before the synthetic check.';
  await edit(ctx, nb.id, p.alan, P(2 * D + 21 * 60), (c) => {
    markdown(c, '## Root cause').options.text = causes([
      `- Category pages were slow before the impact started: search p95 went from ${fmtMs(sim.p95Early)} at ${hhmm(P(FROM_M))} to ${fmtMs(sim.p95Late)} by ${hhmm(P(-13))}, as morning traffic grew and the unindexed queries queued for pool connections. ${pageSentence}`,
    ]);
  });
  await comment(ctx, nb.id, {
    cell: latencyCell,
    parent: thread,
    by: p.alan,
    at: P(2 * D + 21 * 60 + 3),
    body: `Yes: without the index every category query scanned \`products\`, and as traffic grew they queued for connections. Added it to the contributing factors. ${pageSentence}`,
  });
  await resolveThread(ctx, thread, p.grace, P(2 * D + 22 * 60));
  await comment(ctx, nb.id, {
    cell: actionsCell,
    by: p.katherine,
    at: P(2 * D + 23 * 60),
    mentions: [p.ada],
    body: `@${p.ada.name} for the load test item I need a staging copy of the shop database at production size: with the few thousand products in staging a sequential scan is fast enough to hide a missing index. Can platform set one up?`,
  });

  // v5: reviewed and shared; the template's snapshot instructions give way to when the data was frozen.
  await edit(ctx, nb.id, p.grace, P(3 * D - 5), (c) => {
    const head = markdown(c, '# Postmortem');
    head.options.text = swap(head.options.text, '| **Review status** | In review |', '| **Review status** | Reviewed |');
    markdown(c, '## What the telemetry shows').options.text = [
      '## What the telemetry shows',
      '',
      `Graphs, logs and traces for \`search\` over the incident window, frozen on ${longDate(snapAt)} so the review keeps them after the raw telemetry ages out.`,
    ].join('\n');
    markdown(c, '## Action items').options.text = actionItems(key, p, [true, true]);
  });
  const share = await createShare(ctx, nb.id, { expiresIn: '30d', createdById: p.grace.id, now: P(3 * D) });
  await ctx.db
    .update(notebookShares)
    .set({ createdAt: new Date(P(3 * D)), views: 14, lastViewedAt: new Date(kit.start - 3 * HOUR) })
    .where(eq(notebookShares.id, share.id));
  return nb;
}

// ------------------------------------------------------------------ payments: the team template and the live investigation

const FAILED_ORDERS = {
  type: 'toplist',
  title: 'Failed orders by reason',
  options: {
    queries: [{ name: 'a', source: 'metrics', query: 'sum:acme.orders.failed{env:prod} by {reason}.as_count()' }],
    formulas: [],
    reducer: 'sum',
    limit: 10,
    order: 'desc',
  },
};

const HOW_TO_CHECK = ['Deploys and changes below; payments and checkout versions', "The processor's status page; slowest requests and their traces", 'Failed orders by reason; errors by payment method'];

function paymentsIntro(o: { title: string; intro: string; symptoms: string[]; status: [string, string, string]; checked: number }): string {
  const checklist = ['Send a test charge through the backup processor', 'Route 10% of card payments to the backup', 'Watch failed orders for 5 minutes, then move the rest', 'Post a status page update'];
  return [
    `# ${o.title}`,
    '',
    o.intro,
    '',
    '## Symptoms',
    '',
    ...(o.symptoms.length ? o.symptoms.map((s) => `- ${s}`) : ['- ']),
    '',
    '## Hypotheses',
    '',
    '| # | Hypothesis | How to check | Status |',
    '|---|---|---|---|',
    `| 1 | Our own deploy or config change | ${HOW_TO_CHECK[0]} | ${o.status[0]} |`,
    `| 2 | The processor is degraded | ${HOW_TO_CHECK[1]} | ${o.status[1]} |`,
    `| 3 | Only some payment methods fail | ${HOW_TO_CHECK[2]} | ${o.status[2]} |`,
    '',
    '## Failover checklist',
    '',
    ...checklist.map((item, i) => `- [${i < o.checked ? 'x' : ' '}] ${item}`),
  ].join('\n');
}

async function paymentsTemplate(kit: DemoKit, p: People): Promise<NotebookRow> {
  const { ctx } = kit;
  const at = kit.start - 40 * DAY;
  const svc = await templateService(ctx, kit.story.services.payments);
  const c = builtinNotebook('investigation', { service: svc, now: at });
  c.title = 'Payment processor outage';
  markdown(c, '# ').options.text = paymentsIntro({
    title: c.title,
    intro: 'Card charges failing or timing out at a payment processor. Write down what you check and what you rule out as you go: the next responder starts from here.',
    symptoms: [],
    status: ['Open', 'Open', 'Open'],
    checked: 0,
  });
  const latency = c.cells.findIndex((x) => x.title === 'Latency');
  if (latency < 0) throw new Error('no Latency cell');
  c.cells.splice(latency + 1, 0, FAILED_ORDERS as unknown as Cell);
  const template = asTemplate(parseNotebook(c), 'Card charges failing or timing out at a payment processor: symptoms, hypotheses and the failover checklist');
  template.tags = ['investigation', 'payments'];
  return create(ctx, parseNotebook(template), at, { actorId: p.katherine.id, isTemplate: true, serviceId: svc.id, summary: 'Saved from "Investigation: PayPal capture errors"' });
}

async function stripeInvestigation(kit: DemoKit, p: People, template: NotebookRow): Promise<NotebookRow> {
  const { ctx } = kit;
  const row = await incidentByTitle(ctx, 'Card payments failing for some customers');
  const key = keyOf(row);
  const story = storyFor(kit.start);
  const T = (m: number) => story.stripeOutage + m * MINUTE;
  const title = 'Investigation: Stripe charge timeouts';
  const nb = await create(ctx, instantiate(contentOf(template), title), T(12), {
    actorId: p.katherine.id,
    serviceId: kit.story.services.payments,
    incidentId: row.id,
    summary: 'Created from the Payment processor outage template',
  });
  await pinOnIncident(kit, row, nb.id, 'Investigation notebook', p.katherine, T(12) + 30_000);
  const intro = `Started at ${hhmm(T(12))} UTC for [${key}](/incidents/${key}). Write down what you check and what you rule out as you go: the next responder starts from here.`;
  const symptoms = [`Card charges to Stripe (\`POST /v1/charges\`) time out since ${hhmm(T(0))} UTC and the orders fail with \`processor_timeout\`.`, 'Card declines are at their usual rate.'];
  const ruledOut = `Ruled out: checkout 2.15.0 went out at ${hhmm(story.checkoutDeploy)} UTC, ${fmtSpan(T(0) - story.checkoutDeploy)} before; payments has not changed`;

  await edit(ctx, nb.id, p.katherine, T(15), (c) => {
    markdown(c, '# ').options.text = paymentsIntro({
      title,
      intro,
      symptoms,
      status: [ruledOut, 'Likely: status.stripe.com shows elevated API errors', 'Cards only so far: PayPal is normal'],
      checked: 0,
    });
    const ev = byTitle(c, 'Deploys and changes');
    if (ev.type !== 'event_stream') throw new Error('"Deploys and changes" is not an event stream');
    ev.options = { query: 'env:prod', kinds: ['deployment', 'config', 'feature_flag'], limit: 25 };
  });

  const ids = await cellIds(ctx, nb.id);
  const slowest = byTitle(ids, 'Slowest requests').id;
  const question = await comment(ctx, nb.id, {
    cell: slowest,
    by: p.grace,
    at: T(21),
    body: 'Apple Pay goes through Stripe too, but none of the slow charges here are Apple Pay. Only cards?',
  });
  await comment(ctx, nb.id, {
    cell: slowest,
    parent: question,
    by: p.katherine,
    at: T(23),
    body: "Looks like it: Apple Pay and PayPal charges are slower than usual but they succeed; card authorizations are the ones timing out. I'll put it in the hypotheses.",
  });
  await resolveThread(ctx, question, p.katherine, T(24));

  await edit(ctx, nb.id, p.katherine, T(30), (c) => {
    markdown(c, '# ').options.text = paymentsIntro({
      title,
      intro,
      symptoms,
      status: [ruledOut, 'Confirmed: Stripe support case 4815-1623, degraded API performance in us-east-1', 'Cards only: PayPal and Apple Pay (also through Stripe) succeed'],
      checked: 2,
    });
    markdown(c, '## Conclusion').options.text = [
      '## Conclusion',
      '',
      `Stripe is degraded for card charges in us-east-1 (support case 4815-1623). Since ${hhmm(T(29))} UTC 10% of card payments go through the backup processor, and they succeed. Waiting for ${p.ada.name} before moving the rest.`,
      '',
      `Follow-up on [${key}](/incidents/${key}): cut the Stripe client timeout to 3 s and retry once with the same idempotency key.`,
    ].join('\n');
  });
  await comment(ctx, nb.id, {
    cell: null,
    by: p.katherine,
    at: T(31),
    mentions: [p.ada],
    body: `@${p.ada.name} the backup processor has taken 10% of card payments since ${hhmm(T(29))} without a failure. OK to move the rest?`,
  });
  return nb;
}

// ------------------------------------------------------------------ checkout: the weekly review

function weeklyIntro(weekEnding: number, highlights: string[], concerns: string[]): string {
  return [
    '# Checkout: weekly review',
    '',
    `The week ending ${longDate(weekEnding)}. Fill in the highlights before the meeting; graphs cover the last seven days.`,
    '',
    '## Highlights',
    '',
    ...highlights.map((s) => `- ${s}`),
    '',
    '## Concerns',
    '',
    ...concerns.map((s) => `- ${s}`),
  ].join('\n');
}

async function checkoutReview(kit: DemoKit, p: People, shop: Shop, investigation: NotebookRow | null): Promise<NotebookRow> {
  const { ctx, start } = kit;
  const story = storyFor(start);
  const svc = await templateService(ctx, kit.story.services.checkout);
  const v1 = builtinNotebook('weekly_service_review', { service: svc, title: 'Weekly review: Checkout', now: start - 21 * DAY });
  v1.tags = ['weekly-review', 'checkout'];
  const nb = await create(ctx, v1, start - 21 * DAY, { actorId: p.grace.id, serviceId: svc.id, summary: 'Created from the Weekly service review template' });

  await edit(ctx, nb.id, p.grace, start - 7 * DAY - 2 * HOUR, (c) => {
    markdown(c, '# ').options.text = weeklyIntro(
      start - 7 * DAY,
      ['Coupon engine v2 passed its load test in staging.', 'Order confirmation emails moved from checkout to order-worker, so checking out no longer waits on the mail server.'],
      ['order-worker on k8s-node-c1 keeps restarting. It looks like a slow leak; watching it.'],
    );
    markdown(c, '## Action items').options.text = [
      '## Action items',
      '',
      `- [x] Load test coupon engine v2 before it ships (${p.katherine.name})`,
      `- [ ] Find out why order-worker keeps restarting (${p.alan.name})`,
    ].join('\n');
  });

  const lastOom = Math.max(...shop.ooms(start - 6 * HOUR, start - 90 * MINUTE));
  const concerns = [
    'About 2.5% of orders fail since 2.15.0 with a `NullPointerException` in the coupon engine.',
    'Reserving inventory locks one row at a time (`SELECT … FOR UPDATE` per item), so orders for the same items wait on each other.',
    `order-worker on k8s-node-c1 is OOM-killed every 2 h 10 min; the last kill was at ${hhmm(lastOom)} UTC.`,
  ];
  const highlights = [`Checkout 2.15.0 shipped today at ${hhmm(story.checkoutDeploy)} UTC: coupon engine v2, and inventory is reserved with \`SELECT … FOR UPDATE\` so we stop overselling.`];
  const actions = [
    `- [ ] Ship 2.15.1 with the coupon fix (${p.grace.name})`,
    `- [ ] Reserve all of an order's items with one \`SELECT … FOR UPDATE\`, rows sorted by SKU (${p.alan.name})`,
    `- [ ] Take a heap dump of order-worker before the next OOM kill (${p.katherine.name})`,
  ];
  await edit(ctx, nb.id, p.grace, start - 90 * MINUTE, (c) => {
    markdown(c, '# ').options.text = weeklyIntro(start, highlights, concerns);
    markdown(c, '## Action items').options.text = ['## Action items', '', ...actions].join('\n');
  });

  // The Stripe incident starts during the week's last hours.
  const live = await incidentByTitle(ctx, 'Card payments failing for some customers').catch(() => null);
  const T = (m: number) => story.stripeOutage + m * MINUTE;
  if (live) {
    const key = keyOf(live);
    const refs = [`[${key}](/incidents/${key})`, ...(investigation ? [`[investigation](/notebooks/${investigation.id})`] : [])].join(', ');
    await edit(ctx, nb.id, p.grace, T(24), (c) => {
      markdown(c, '# ').options.text = weeklyIntro(start, highlights, [...concerns, `Card payments are failing since ${hhmm(T(0))} UTC: Stripe charges time out (${refs}).`]);
      markdown(c, '## Action items').options.text = [
        '## Action items',
        '',
        ...actions,
        `- [ ] Cut the Stripe client timeout to 3 s and retry once with the same idempotency key (${p.katherine.name})`,
      ].join('\n');
    });
  }

  await saveReport(
    ctx,
    nb.id,
    { enabled: true, weekday: 1, hour: 9, timezone: 'America/New_York', recipients: ['checkout-team@example.com'], channelIds: [kit.story.opsChannelId] },
    p.grace.id,
  );
  const [report] = await ctx.db.select().from(notebookReports).where(eq(notebookReports.notebookId, nb.id));
  if (report?.nextRunAt) {
    await ctx.db
      .update(notebookReports)
      .set({ lastSentAt: new Date(report.nextRunAt.getTime() - 7 * DAY) })
      .where(eq(notebookReports.notebookId, nb.id));
  }
  return nb;
}

// ------------------------------------------------------------------ the on-call handoff

async function handoff(kit: DemoKit, p: People, shop: Shop): Promise<NotebookRow> {
  const { ctx, start } = kit;
  const at = start - 2 * HOUR - 15 * MINUTE;
  const story = storyFor(start);
  const last = Math.max(...shop.ooms(at - 6 * HOUR, at));
  const next = Math.min(...shop.ooms(at, at + 6 * HOUR));
  const text = [
    '# On-call handoff: platform primary',
    '',
    `${hhmm(at)} UTC, ${p.alan.name} → ${p.ada.name}. No open incidents.`,
    '',
    '## Watch list',
    '',
    `- **order-worker OOM kills.** The pod on k8s-node-c1 is OOM-killed every 2 h 10 min (last at ${hhmm(last)}, next due around ${hhmm(next)} UTC). Kubernetes restarts it and the orders it was handling are retried; the heap graph below shows it filling up.`,
    `- **Search is slower** since ${hhmm(story.searchDrift)} UTC, when the products index \`refresh_interval\` went from 30 s to 1 s (acme/infra#418). Nothing fails, but p95 is up.`,
    `- **Checkout 2.15.0** fails about 2.5% of orders with a \`NullPointerException\` in the coupon engine. ${p.grace.name} is on the fix.`,
  ].join('\n');
  const heap = (name: string, metric: string) => ({ name, source: 'metrics', query: `max:${metric}{service:order-worker,jvm.memory.type:heap} by {host}`, hidden: true });
  const content = parseNotebook(
    {
      title: 'On-call handoff: platform primary',
      description: 'What the next primary needs to know',
      tags: ['on-call', 'handoff'],
      time: { preset: '12h' },
      variables: [],
      cells: [
        { type: 'markdown', title: '', options: { text } },
        { type: 'alert_list', title: 'Open alerts', options: { status: 'open', limit: 10 } },
        { type: 'monitor_summary', title: 'Monitors', options: { display: 'both' } },
        {
          type: 'timeseries',
          title: 'order-worker heap',
          options: {
            queries: [heap('a', 'jvm.memory.used'), heap('b', 'jvm.memory.limit')],
            formulas: [{ formula: 'a / b * 100', alias: 'Heap used' }],
            unit: 'percent',
            markers: [{ value: 90, label: 'Pages', color: 'red' }],
          },
        },
        FAILED_ORDERS,
      ],
    },
    { regenerateIds: true },
  );
  return create(ctx, content, at, { actorId: p.alan.id });
}

// ------------------------------------------------------------------ seed

export const seed: DemoSeed = async (kit) => {
  const { ctx, story } = kit;
  const person = (who: { id: string; name?: string }, fallback: string): Person => ({ id: who.id, name: who.name || fallback });
  const people: People = {
    ada: person(story.people.ada, 'Ada Lovelace'),
    grace: person(story.people.grace, 'Grace Hopper'),
    alan: person(story.people.alan, 'Alan Turing'),
    katherine: person(story.people.katherine, 'Katherine Johnson'),
  };
  const shop = createShop(kit.start);
  const attempt = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      kit.log(`Demo notebook "${what}" failed: ${errorMessage(err)}`);
      return null;
    }
  };

  const template = await attempt('Payment processor outage', () => paymentsTemplate(kit, people));
  const investigation = template ? await attempt('Investigation: Stripe charge timeouts', () => stripeInvestigation(kit, people, template)) : null;
  const postmortem = await attempt('Postmortem: Slow search results', () => searchPostmortem(kit, people, shop));
  const review = await attempt('Weekly review: Checkout', () => checkoutReview(kit, people, shop, investigation));
  const onCall = await attempt('On-call handoff', () => handoff(kit, people, shop));

  // Ada (the demo login) has the review among her favorites and the latest notebooks in her recents.
  await attempt('Favorites and recents', async () => {
    if (review) await setFavorite(ctx, review.id, people.ada.id, true);
    for (const nb of [onCall, postmortem, investigation]) if (nb) await recordView(ctx, nb.id, people.ada.id);
  });

  const count = [investigation, postmortem, review, onCall].filter(Boolean).length;
  const live = investigation ? "; Katherine's Stripe investigation is live" : '';
  return { lines: [`Notebooks:    ${count} notebooks and ${template ? 'a team template' : 'no team template'}${live} (/notebooks)`] };
};
