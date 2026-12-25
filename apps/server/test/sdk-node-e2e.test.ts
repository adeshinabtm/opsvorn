// @opsvorn/sdk-node end to end: a real Opsvorn on a real port, and the SDK's two example services
// (storefront: ES modules, Express 5, winston, fetch and http.get; inventory: CommonJS, Fastify 5,
// pino, PostgreSQL when one is reachable) started with `--import` / `-r @opsvorn/sdk-node/register`.
// After driving traffic through them and stopping them with SIGTERM, everything is checked through
// Opsvorn's own query APIs: distributed traces, DB spans, code origin, exception events, error issues
// with stack frames, logs linked to traces, custom and runtime metrics, and the SDK download.
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePendingLinks } from "../src/telemetry/traces/runtime";
import { bootIntake, type Harness, type Json } from "./intake-helpers";

const SDK_DIR = fileURLToPath(
  new URL("../../../packages/sdk-node/", import.meta.url),
);
const SDK_VERSION = (
  JSON.parse(readFileSync(`${SDK_DIR}package.json`, "utf8")) as {
    version: string;
  }
).version;
const REPO_DIR = fileURLToPath(new URL("../../../", import.meta.url));
/** `opsvorn.code.path` of an example: relative to the git repository root, or to the package without one. */
const codePath = (file: string) =>
  existsSync(`${REPO_DIR}.git`) ? `packages/sdk-node/${file}` : file;

interface Service {
  child: ChildProcess;
  url: string;
  output(): string;
  /** SIGTERM, then the exit code (null when it had to be killed). */
  stop(): Promise<number | null>;
}

interface Exchange {
  status: number;
  body: Json;
}

const children: ChildProcess[] = [];

/** The test process's environment without any SDK, OpenTelemetry or Datadog settings. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      /^(OPSVORN_|OTEL_|DD_)/.test(k) ||
      k === "NODE_OPTIONS" ||
      k === "DATABASE_URL"
    )
      continue;
    env[k] = v;
  }
  return env;
}

function startService(
  name: string,
  args: string[],
  env: Record<string, string>,
): Promise<Service> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], {
      cwd: SDK_DIR,
      env: { ...cleanEnv(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let out = "";
    let started = false;
    const exited = new Promise<number | null>((res) =>
      child.once("exit", (code) => res(code)),
    );
    const onData = (chunk: string) => {
      out += chunk;
      const m = /listening on (http:\/\/[\d.]+:\d+)/.exec(out);
      if (m && !started) {
        started = true;
        resolve({
          child,
          url: m[1]!,
          output: () => out,
          async stop() {
            if (child.exitCode !== null) return child.exitCode;
            child.kill("SIGTERM");
            const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
            const code = await exited;
            clearTimeout(timer);
            return code;
          },
        });
      }
    };
    child.stdout!.setEncoding("utf8").on("data", onData);
    child.stderr!.setEncoding("utf8").on("data", onData);
    void exited.then((code) => {
      if (!started)
        reject(new Error(`${name} exited (${code}) before listening:\n${out}`));
    });
  });
}

/** A fresh database for the inventory service, or undefined when no Postgres is reachable. */
async function scratchDatabase(): Promise<
  { url: string; name: string; drop(): Promise<void> } | undefined
> {
  const adminUrl =
    process.env.OPSVORN_TEST_DATABASE_URL || "postgres:///postgres?host=/tmp";
  const name = `opsvorn_sdk_node_e2e_${process.pid}`;
  const admin = new pg.Client({
    connectionString: adminUrl,
    connectionTimeoutMillis: 3000,
  });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
  } catch {
    await admin.end().catch(() => {});
    return undefined;
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    name,
    async drop() {
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await admin.end().catch(() => {});
      }
    },
  };
}

async function waitFor<T>(
  what: string,
  fn: () => Promise<T | undefined | false>,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

let h: Harness;
let base: string;
let db: Awaited<ReturnType<typeof scratchDatabase>>;
let from: number;
let to: number;
const calls: Record<string, Exchange> = {};
const exits: Record<string, number | null> = {};
const output: Record<string, string> = {};

beforeAll(async () => {
  from = Date.now() - 60_000;
  h = await bootIntake();
  await h.opsvorn.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(h.opsvorn.app.server.address() as AddressInfo).port}`;
  db = await scratchDatabase();

  const sdk = (service: string, version: string): Record<string, string> => ({
    OPSVORN_ENDPOINT: base,
    OPSVORN_INGEST_KEY: h.key,
    OPSVORN_SERVICE: service,
    OPSVORN_ENV: "e2e",
    OPSVORN_VERSION: version,
    OPSVORN_FLUSH_INTERVAL: "200",
    PORT: "0",
    HOST: "127.0.0.1",
  });
  const inventory = await startService(
    "inventory",
    ["-r", "@opsvorn/sdk-node/register", "examples/inventory.cjs"],
    {
      ...sdk("inventory", "1.4.0"),
      FAIL_EVERY: "3",
      RESTOCK_INTERVAL_MS: "3600000",
      ...(db ? { DATABASE_URL: db.url } : {}),
    },
  );
  const storefront = await startService(
    "storefront",
    ["--import", "@opsvorn/sdk-node/register", "examples/storefront.mjs"],
    {
      ...sdk("storefront", "2.1.0"),
      INVENTORY_URL: inventory.url,
    },
  );

  const call = async (
    key: string,
    method: string,
    path: string,
    body?: Json,
  ) => {
    const res = await fetch(storefront.url + path, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    calls[key] = { status: res.status, body: (await res.json()) as Json };
  };
  await call("home", "GET", "/");
  await call("product", "GET", "/products/SKU-1001");
  await call("missing", "GET", "/products/NOPE-1");
  // Every 3rd reservation fails in the inventory's warehouse call (FAIL_EVERY=3).
  await call("checkout1", "POST", "/checkout", {
    sku: "SKU-1006",
    quantity: 1,
  });
  await call("checkout2", "POST", "/checkout", {
    sku: "SKU-1006",
    quantity: 1,
  });
  await call("checkout3", "POST", "/checkout", {
    sku: "SKU-1006",
    quantity: 1,
  });
  // Unknown coupons hit the storefront's deliberate TypeError before anything is reserved.
  await call("bogus", "POST", "/checkout", {
    sku: "SKU-1002",
    quantity: 2,
    coupon: "BOGUS",
  });
  await call("coupon", "POST", "/checkout", {
    sku: "SKU-1002",
    quantity: 2,
    coupon: "welcome10",
    currency: "EUR",
  });
  await call("slow", "GET", "/slow");

  exits.storefront = await storefront.stop();
  exits.inventory = await inventory.stop();
  output.storefront = storefront.output();
  output.inventory = inventory.output();
  to = Date.now() + 60_000;
}, 180_000);

afterAll(async () => {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  await h?.close();
  await db?.drop();
});

const range = () => `from=${from}&to=${to}`;

async function entrySpans(service: string): Promise<Json[]> {
  const res = await h.api<{ spans: Json[] }>("POST", "/apm/spans/search", {
    query: `service:${service}`,
    from,
    to,
    limit: 200,
    entryOnly: true,
  });
  return res.spans;
}

/** The trace of the earliest matching request. */
async function traceOf(
  service: string,
  resource: string,
  httpStatus: number,
): Promise<Json> {
  const matching = (await entrySpans(service)).filter(
    (s) => s.resource === resource && s.httpStatus === httpStatus,
  );
  const span = matching.sort((a, b) => a.start - b.start)[0];
  expect(span, `${service} ${resource} ${httpStatus}`).toBeDefined();
  return h.api("GET", `/apm/traces/${span!.traceId}`);
}

function childrenOf(trace: Json, span: Json): Json[] {
  return trace.spans.filter((s: Json) => s.parentSpanId === span.spanId);
}

function only(trace: Json, pred: (s: Json) => boolean, what: string): Json {
  const found = trace.spans.filter(pred);
  expect(found, what).toHaveLength(1);
  return found[0];
}

describe("Node.js SDK end to end", () => {
  it("serves the traffic and exits cleanly on SIGTERM", () => {
    expect(
      Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, v.status])),
    ).toEqual({
      home: 200,
      product: 200,
      missing: 404,
      checkout1: 201,
      checkout2: 201,
      checkout3: 502,
      bogus: 500,
      coupon: 201,
      slow: 200,
    });
    expect(calls.coupon!.body).toMatchObject({ total: 33.3, currency: "EUR" });
    expect(exits).toEqual({ storefront: 0, inventory: 0 });
    // The SDK's startup line; no warning about a missing ingest key or failed exports.
    expect(output.inventory).toContain(
      `[opsvorn] Opsvorn SDK for Node.js ${SDK_VERSION} started: service=inventory`,
    );
    expect(output.storefront).toContain(
      `[opsvorn] Opsvorn SDK for Node.js ${SDK_VERSION} started: service=storefront`,
    );
    expect(output.inventory).toContain(
      db
        ? "inventory (postgres store) listening"
        : "inventory (memory store) listening",
    );
    for (const out of Object.values(output))
      expect(out).not.toMatch(
        /ingest key|export failed|\[opsvorn\].*(error|warn)/i,
      );
  });

  it("reports both services as instrumented Node.js services with their routes and dependencies", async () => {
    await waitFor("both services", async () => {
      const { services } = await h.api<{ services: Json[] }>(
        "GET",
        `/apm/services?${range()}&inferred=false`,
      );
      return services.length >= 2;
    });
    const { services } = await h.api<{ services: Json[] }>(
      "GET",
      `/apm/services?${range()}`,
    );
    const byName = Object.fromEntries(services.map((s) => [s.service, s]));
    expect(byName.storefront).toMatchObject({
      inferred: false,
      language: "nodejs",
      envs: ["e2e"],
    });
    expect(byName.inventory).toMatchObject({
      inferred: false,
      language: "nodejs",
      envs: ["e2e"],
    });

    // Storefront and inventory spans arrive in different batches: the call edges between them are
    // resolved by the apm-links loop (every 15 s in production).
    await resolvePendingLinks(h.opsvorn.ctx);
    const shop = await h.api("GET", `/apm/services/storefront?${range()}`);
    expect(shop.versions.map((v: Json) => v.version)).toEqual(["2.1.0"]);
    const shopResources = shop.resources.map((r: Json) => r.resource);
    expect(shopResources).toEqual(
      expect.arrayContaining([
        "GET /",
        "GET /products/:sku",
        "GET /slow",
        "POST /checkout",
      ]),
    );
    // Routes are named after their templates, never after the raw path.
    expect(shopResources.filter((r: string) => /SKU-|NOPE/.test(r))).toEqual(
      [],
    );
    // The client spans' peer (127.0.0.1) is recognized as the inventory service.
    expect(shop.downstream.map((d: Json) => d.name)).toEqual(["inventory"]);

    const inv = await h.api("GET", `/apm/services/inventory?${range()}`);
    expect(inv.versions.map((v: Json) => v.version)).toEqual(["1.4.0"]);
    const invResources = inv.resources.map((r: Json) => r.resource);
    expect(invResources).toEqual(
      expect.arrayContaining([
        "GET /items",
        "GET /items/:sku",
        "GET /reports/slow",
        "POST /reserve",
        "inventory.migrate",
      ]),
    );
    expect(invResources.filter((r: string) => /SKU-|NOPE/.test(r))).toEqual([]);
    expect(inv.upstream.map((d: Json) => d.name)).toContain("storefront");
    expect(inv.downstream.map((d: Json) => d.name)).toContain("warehouse");
  });

  it("joins a checkout into one trace across both services, over http.get and fetch", async () => {
    const trace = await traceOf("storefront", "POST /checkout", 201);
    expect(trace.orphanCount).toBe(0);
    expect(trace.services.map((s: Json) => s.service).sort()).toEqual([
      "inventory",
      "storefront",
    ]);

    const root = only(trace, (s) => s.spanId === trace.rootSpanId, "root");
    expect(root).toMatchObject({
      service: "storefront",
      kind: "server",
      name: "POST /checkout",
      resource: "POST /checkout",
      httpStatus: 201,
      parentSpanId: null,
    });
    // Code origin of the route handler.
    expect(root.attributes).toMatchObject({
      "code.function": "checkout",
      "opsvorn.code.path": codePath("examples/storefront.mjs"),
      "code.line.number": 107,
    });

    // http.get → GET /items/:sku and fetch → POST /reserve, each a client span parenting the inventory's server span.
    const item = only(
      trace,
      (s) =>
        s.service === "inventory" &&
        s.kind === "server" &&
        s.resource === "GET /items/:sku",
      "GET /items/:sku",
    );
    const reserve = only(
      trace,
      (s) =>
        s.service === "inventory" &&
        s.kind === "server" &&
        s.resource === "POST /reserve",
      "POST /reserve",
    );
    for (const [server, method] of [
      [item, "GET"],
      [reserve, "POST"],
    ] as const) {
      const client = trace.spans.find(
        (s: Json) => s.spanId === server.parentSpanId,
      );
      expect(client).toMatchObject({
        service: "storefront",
        kind: "client",
        name: method,
        parentSpanId: root.spanId,
      });
      expect(client.attributes).toMatchObject({
        "http.request.method": method,
        "http.response.status_code": server.httpStatus,
      });
      expect(server.attributes["code.function"]).toBe(
        server === item ? "getItem" : "reserveStock",
      );
      expect(server.attributes["opsvorn.code.path"]).toBe(
        codePath("examples/inventory.cjs"),
      );
    }
    expect(item.httpStatus).toBe(200);
    expect(reserve.httpStatus).toBe(201);

    const pricing = only(
      trace,
      (s) => s.name === "storefront.price_cart",
      "price_cart",
    );
    expect(pricing).toMatchObject({
      kind: "internal",
      parentSpanId: root.spanId,
      status: "unset",
    });
    expect(pricing.attributes).toMatchObject({
      "cart.sku": "SKU-1006",
      "cart.total": 349,
    });

    const sync = only(
      trace,
      (s) => s.name === "warehouse.sync",
      "warehouse.sync",
    );
    expect(sync).toMatchObject({
      service: "inventory",
      kind: "client",
      peerService: "warehouse",
      status: "unset",
    });

    // The data layer: pg queries against the scratch database, or the in-memory store's own spans.
    const dataSpans = childrenOf(trace, reserve).concat(
      childrenOf(trace, item),
    );
    if (db) {
      const queries = trace.spans.filter(
        (s: Json) => s.attributes["db.system"] === "postgresql",
      );
      expect(queries.length).toBeGreaterThanOrEqual(5);
      expect(
        queries.every(
          (s: Json) =>
            s.service === "inventory" &&
            s.kind === "client" &&
            s.attributes["db.name"] === db!.name,
        ),
      ).toBe(true);
      const statements = queries.map((s: Json) =>
        String(s.attributes["db.statement"]),
      );
      expect(statements).toEqual(
        expect.arrayContaining([
          "BEGIN",
          "COMMIT",
          expect.stringMatching(
            /^UPDATE inventory_items SET stock = stock - \$2/,
          ),
        ]),
      );
      expect(
        queries.find((s: Json) =>
          /^SELECT sku, name/.test(s.attributes["db.statement"]),
        )?.parentSpanId,
      ).toBe(item.spanId);
      expect(queries.map((s: Json) => s.peerService)).toContain(
        `postgresql:${db.name}`,
      );
    } else {
      expect(dataSpans.map((s: Json) => s.name).sort()).toEqual([
        "inventory.store get",
        "inventory.store reserve",
      ]);
    }
  });

  it("records the failing dependency call as an exception event and marks the trace as failed", async () => {
    const trace = await traceOf("storefront", "POST /checkout", 502);
    expect(trace.errorCount).toBeGreaterThanOrEqual(3);
    const root = only(trace, (s) => s.spanId === trace.rootSpanId, "root");
    expect(root).toMatchObject({ service: "storefront", status: "error" });
    const reserve = only(
      trace,
      (s) =>
        s.service === "inventory" &&
        s.kind === "server" &&
        s.resource === "POST /reserve",
      "POST /reserve",
    );
    expect(reserve).toMatchObject({ status: "error", httpStatus: 500 });

    const sync = only(
      trace,
      (s) => s.name === "warehouse.sync",
      "warehouse.sync",
    );
    expect(sync.status).toBe("error");
    const event = sync.events.find((e: Json) => e.name === "exception");
    expect(event.attributes).toMatchObject({
      "exception.type": "WarehouseSyncError",
      "exception.message":
        "warehouse eu-west-2 rejected the reservation of 1 x SKU-1006: lock timeout",
    });
    expect(event.attributes["exception.stacktrace"]).toMatch(
      /at pushToWarehouse \(.*examples\/inventory\.cjs:\d+:\d+\)/,
    );
    expect(
      root.events.find((e: Json) => e.name === "exception")?.attributes[
        "exception.type"
      ],
    ).toBe("UpstreamError");
    if (db) {
      // The reservation's transaction was rolled back.
      expect(
        trace.spans.some(
          (s: Json) => s.attributes["db.statement"] === "ROLLBACK",
        ),
      ).toBe(true);
    }
  });

  it("groups errors into issues whose frames point at the application code", async () => {
    const { issues } = await waitFor("three error issues", async () => {
      const res = await h.api<{ issues: Json[] }>(
        "GET",
        `/apm/errors?${range()}&status=all`,
      );
      return res.issues.length >= 3 && res;
    });
    const byType = Object.fromEntries(issues.map((i) => [i.errorType, i]));
    // Thrown inside the price_cart span, so the issue belongs to that span's resource.
    expect(byType.TypeError).toMatchObject({
      service: "storefront",
      resource: "storefront.price_cart",
    });
    expect(byType.TypeError.message).toMatch(/reading 'percent'/);
    expect(byType.UpstreamError).toMatchObject({
      service: "storefront",
      resource: "POST /checkout",
    });
    expect(byType.WarehouseSyncError).toMatchObject({ service: "inventory" });

    const detail = await h.api("GET", `/apm/errors/${byType.TypeError.id}`);
    const top = detail.frames.find((f: Json) => f.inApp);
    expect(top).toMatchObject({ fn: "applyCoupon", line: 80, inApp: true });
    expect(top.file).toMatch(/examples\/storefront\.mjs$/);
    expect(
      detail.frames.some(
        (f: Json) => !f.inApp && /node_modules|node:/.test(f.file ?? f.raw),
      ),
    ).toBe(true);
    // The failing pricing span is in the same trace as the 500.
    const trace = await h.api("GET", `/apm/traces/${detail.sample.traceId}`);
    const root = only(trace, (s) => s.spanId === trace.rootSpanId, "root");
    expect(root).toMatchObject({ httpStatus: 500, status: "error" });
    expect(
      only(trace, (s) => s.name === "storefront.price_cart", "price_cart")
        .status,
    ).toBe("error");
  });

  it("links application logs from winston and pino to their traces", async () => {
    const search = async (query: string) =>
      (
        await h.api<{ logs: Json[] }>("POST", "/logs/search", {
          query,
          from,
          to,
          limit: 500,
          sort: "asc",
        })
      ).logs;
    const shop = await waitFor("storefront logs", async () => {
      const logs = await search("service:storefront");
      return logs.some((l) => l.message === "shutting down") && logs;
    });
    const placed = shop.filter((l) => l.message === "order placed");
    expect(placed).toHaveLength(3);
    for (const l of placed) {
      expect(l).toMatchObject({ status: "info", env: "e2e" });
      expect(l.traceId).toMatch(/^[0-9a-f]{32}$/);
      const trace = await h.api("GET", `/apm/traces/${l.traceId}`);
      expect(trace.spans.some((s: Json) => s.spanId === l.spanId)).toBe(true);
    }
    expect(placed.map((l) => l.attributes.currency).sort()).toEqual([
      "EUR",
      "USD",
      "USD",
    ]);
    const failed = shop.filter((l) => l.message === "request failed");
    expect(failed.map((l) => l.status)).toEqual(["error", "error"]);
    expect(failed.every((l) => l.traceId)).toBe(true);
    expect(shop.find((l) => l.message === "product not found")).toMatchObject({
      status: "warn",
    });

    const inv = await search("service:inventory");
    const reserved = inv.filter((l) => l.message === "stock reserved");
    expect(reserved).toHaveLength(3);
    expect(
      reserved.every(
        (l) => /^[0-9a-f]{32}$/.test(l.traceId) && l.status === "info",
      ),
    ).toBe(true);
    const missing = inv.find((l) => l.message === "item not found");
    expect(missing).toMatchObject({ status: "warn" });
    // The storefront's 404 and the inventory's warning are the same request.
    expect(missing!.traceId).toBe(
      shop.find((l) => l.message === "product not found")!.traceId,
    );
  });

  it("exports custom metrics and Node.js runtime metrics", async () => {
    /**
     * Series stats by group ("*" when ungrouped). One-hour buckets ending an hour from now, so no
     * bucket is in progress (counts in an in-progress last bucket show the last complete window).
     */
    const query = async (q: string, stat: "sum" | "max" | "min" = "sum") => {
      const res = await h.api<{ series: Json[] }>("POST", "/metrics/query", {
        queries: { a: q },
        from,
        to: Date.now() + 3_600_000,
        step: 3_600_000,
      });
      return Object.fromEntries(
        res.series.map((s) => [
          Object.values(s.group).join(",") || "*",
          s.stats[stat],
        ]),
      );
    };
    await waitFor("checkout metrics", async () =>
      Object.values(
        await query("sum:storefront.checkouts{*} by {result}.as_count()"),
      ).some((v) => v !== null),
    );
    expect(
      await query(
        "sum:storefront.checkouts{service:storefront} by {result}.as_count()",
      ),
    ).toEqual({ completed: 3, failed: 1 });
    expect(
      await query(
        "sum:inventory.reservations{service:inventory} by {result}.as_count()",
      ),
    ).toEqual({ reserved: 3, failed: 1 });
    const stockMax = await query(
      "max:inventory.stock.remaining{*} by {sku}.rollup(max)",
      "max",
    );
    expect(Object.keys(stockMax).sort()).toEqual([
      "SKU-1001",
      "SKU-1002",
      "SKU-1003",
      "SKU-1004",
      "SKU-1005",
      "SKU-1006",
    ]);
    expect(
      await query(
        "min:inventory.stock.remaining{sku:SKU-1006}.rollup(min)",
        "min",
      ),
    ).toEqual({ "*": 1 });
    expect(
      await query("max:storefront.order.value{*} by {currency}", "max"),
    ).toEqual({ EUR: 33.3, USD: 349 });

    const { metrics } = await h.api<{ metrics: Json[] }>(
      "GET",
      "/metrics/catalog?q=runtime.node&tag=service:inventory&limit=200",
    );
    const names = metrics.map((m) => m.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "runtime.node.cpu.total",
        "runtime.node.mem.rss",
        "runtime.node.mem.heap_used",
        "runtime.node.heap.used_size.by.space",
        "runtime.node.event_loop.delay",
        "runtime.node.event_loop.utilization",
        "runtime.node.process.active_handles",
      ]),
    );
    expect(
      metrics.find((m) => m.name === "runtime.node.heap.used_size.by.space")!
        .tagKeys,
    ).toContain("heap_space");
    const rss = await query(
      "max:runtime.node.mem.rss{service:storefront}",
      "max",
    );
    expect(rss["*"]).toBeGreaterThan(10 * 1024 * 1024);
  });

  it("serves the SDK itself for installation", async () => {
    const info = (await (await fetch(`${base}/sdk/node`)).json()) as Json;
    expect(info).toMatchObject({
      name: "@opsvorn/sdk-node",
      version: SDK_VERSION,
      node: ">=18.19",
    });
    expect(info.install).toContain(info.tarball);
    const res = await fetch(`${base}/sdk/node/latest.tgz`);
    expect(res.status).toBe(200);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(
      `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}`,
    ).toBe(info.integrity);
  });
});
