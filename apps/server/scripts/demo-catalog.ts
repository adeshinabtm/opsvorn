// Demo data of the software catalog (/catalog): the Acme shop's teams, systems, services, APIs,
// datastores and queues, imported the way a customer would (one bundle of Backstage catalog-info
// documents plus a Datadog v3 definition), a custom scorecard rule, a first evaluation and a month
// of scorecard history for the trends.
//
// The gaps are deliberate: `recommendations` is only discovered from traces (nobody owns it),
// `catalog`, `order-worker` and `elasticsearch` page nobody, `fraud-check` sends no telemetry, the
// Stripe, PayPal and SendGrid calls are not declared and the declared search → catalog call never
// happens.
// `search` has no on-call annotation: it is matched to the "Search" on-call service by name.
// Datastores and queues are named after the peers APM sees (`<db.system>:<db.name>`,
// `kafka:<topic>`) so that declared and observed dependencies line up.
import { eq } from 'drizzle-orm';
import { catalogScorecardHistory } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import type { DefinitionImportResult } from '../src/shared/catalog';
import type { DemoSeed } from './demo-kit';

const DAY = 86_400_000;
const HISTORY_DAYS = 30;

const DEFINITIONS = `# acme/platform-catalog: catalog-info.yaml
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: engineering
  description: Everyone who builds and runs the Acme shop.
spec:
  type: department
  profile: { displayName: Engineering, email: engineering@acme.example }
  children: [platform, storefront, discovery, payments]
  members: ["user:ada"]
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: platform
  description: Runs the API gateway, Postgres, Redis, Kafka and the paved road every team builds on.
  annotations:
    opsvorn.com/chat: "#platform"
    opsvorn.com/oncall-service: Infrastructure
spec:
  type: team
  profile: { displayName: Platform, email: platform@acme.example }
  parent: engineering
  children: []
  members: ["user:ada", "user:alan", "user:grace"]
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: storefront
  description: The website customers see, from the home page to sign-in.
  annotations:
    opsvorn.com/chat: "#storefront"
spec:
  type: team
  profile: { displayName: Storefront, email: storefront@acme.example }
  parent: engineering
  children: []
  members: ["user:alan", "user:ada"]
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: discovery
  description: Helps customers find products - catalog, search and recommendations.
  annotations:
    opsvorn.com/chat: "#discovery"
spec:
  type: team
  profile: { displayName: Discovery, email: discovery@acme.example }
  parent: engineering
  children: []
  members: ["user:grace", "user:alan"]
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: payments
  description: Checkout, card payments and order fulfilment.
  annotations:
    opsvorn.com/chat: "#payments-oncall"
    opsvorn.com/oncall-service: Payments
spec:
  type: team
  profile: { displayName: Payments, email: payments@acme.example }
  parent: engineering
  children: []
  members: ["user:katherine", "user:grace"]
---
apiVersion: backstage.io/v1alpha1
kind: System
metadata:
  name: shop
  title: Acme Shop
  description: The customer-facing shop - storefront, product catalog, search and recommendations.
  links:
    - { url: "https://docs.acme.example/shop", title: Architecture overview, type: doc }
spec:
  owner: group:storefront
  domain: commerce
---
apiVersion: backstage.io/v1alpha1
kind: System
metadata:
  name: commerce
  title: Commerce
  description: Carts, checkout, card payments and order fulfilment.
  links:
    - { url: "https://docs.acme.example/commerce", title: Commerce handbook, type: doc }
spec:
  owner: group:payments
  domain: commerce
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: storefront-api
  title: Storefront API
  description: Public REST API behind acme.example - products, search, carts and checkout.
  links:
    - { url: "https://docs.acme.example/api", title: API reference, type: doc }
spec:
  type: openapi
  lifecycle: production
  owner: group:platform
  system: shop
  definition:
    $text: https://github.com/acme/api-gateway/blob/main/openapi.yaml
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: payments-grpc
  title: Payments gRPC API
  description: payments.v1.PaymentService - Charge, Capture and Refund.
  links:
    - { url: "https://docs.acme.example/payments/grpc", title: Proto reference, type: doc }
spec:
  type: grpc
  lifecycle: production
  owner: group:payments
  system: commerce
  definition:
    $text: https://github.com/acme/payments/blob/main/proto/payments/v1/payments.proto
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata:
  name: "postgresql:shop"
  title: Shop database
  description: Postgres 16 primary (pg-primary.shop.internal) with one read replica.
  annotations:
    opsvorn.com/oncall-service: Infrastructure
    opsvorn.com/tier: critical
    opsvorn.com/runbook: https://runbooks.example.com/postgres
spec:
  type: database
  owner: group:platform
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata:
  name: redis
  title: Redis cache
  description: Sessions, carts and the product and search caches (redis-cache.shop.internal).
  annotations:
    opsvorn.com/oncall-service: Infrastructure
    opsvorn.com/tier: high
    opsvorn.com/runbook: https://runbooks.example.com/redis
spec:
  type: cache
  owner: group:platform
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata:
  name: elasticsearch
  title: Product search index
  description: Elasticsearch cluster holding the products index.
spec:
  type: search-index
  owner: group:discovery
  system: shop
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata:
  name: "kafka:orders"
  title: orders topic
  description: Paid orders, consumed by order-worker for stock updates and confirmation emails.
  annotations:
    opsvorn.com/oncall-service: Infrastructure
    opsvorn.com/tier: high
spec:
  type: kafka-topic
  owner: group:payments
  system: commerce
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: web-frontend
  title: Web frontend
  description: Server-rendered storefront at acme.example - home, product pages, cart and sign-in.
  annotations:
    github.com/project-slug: acme/web-frontend
    opsvorn.com/oncall-service: Storefront
    opsvorn.com/tier: high
    opsvorn.com/runbook: https://runbooks.example.com/web-frontend
    opsvorn.com/language: nodejs
    opsvorn.com/chat: "#storefront"
  tags: [frontend, customer-facing]
  links:
    - { url: "https://docs.acme.example/web-frontend", title: Developer guide, type: doc }
spec:
  type: website
  lifecycle: production
  owner: group:storefront
  system: shop
  consumesApis: ["api:storefront-api"]
  dependsOn: ["component:api-gateway", "resource:redis"]
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: api-gateway
  title: API gateway
  description: Routes /api traffic to the shop services, with authentication, rate limits and request logs.
  annotations:
    github.com/project-slug: acme/api-gateway
    opsvorn.com/oncall-service: Infrastructure
    opsvorn.com/tier: critical
    opsvorn.com/runbook: https://runbooks.example.com/api-gateway
    opsvorn.com/language: go
  tags: [edge]
  links:
    - { url: "https://docs.acme.example/api-gateway", title: Gateway docs, type: doc }
    - { url: "https://dashboards.acme.example/d/gateway", title: Gateway dashboard, type: dashboard }
spec:
  type: service
  lifecycle: production
  owner: group:platform
  system: shop
  providesApis: ["api:storefront-api"]
  dependsOn: ["component:catalog", "component:search", "component:recommendations", "component:checkout"]
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: catalog
  title: Product catalog
  description: Products, prices and stock levels, cached in Redis.
  annotations:
    github.com/project-slug: acme/catalog
    opsvorn.com/tier: high
    opsvorn.com/language: go
spec:
  type: service
  lifecycle: production
  owner: group:discovery
  system: shop
  dependsOn: ["resource:postgresql:shop", "resource:redis"]
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: search
  title: Search
  description: Product search over the Elasticsearch products index, with a Redis result cache.
  annotations:
    github.com/project-slug: acme/search
    opsvorn.com/tier: high
    opsvorn.com/runbook: https://runbooks.example.com/search
    opsvorn.com/language: python
  links:
    - { url: "https://docs.acme.example/search", title: Relevance tuning guide, type: doc }
spec:
  type: service
  lifecycle: production
  owner: group:discovery
  system: shop
  dependsOn: ["resource:elasticsearch", "resource:redis", "component:catalog"]
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: checkout
  title: Checkout
  description: Carts, stock reservations and order placement. Charges cards through payments and publishes paid orders to Kafka.
  annotations:
    github.com/project-slug: acme/checkout
    opsvorn.com/oncall-service: Checkout
    opsvorn.com/tier: critical
    opsvorn.com/runbook: https://runbooks.example.com/checkout
    opsvorn.com/language: java
    opsvorn.com/chat: "#checkout"
  tags: [customer-facing, pci]
  links:
    - { url: "https://docs.acme.example/checkout", title: Checkout design doc, type: doc }
    - { url: "https://dashboards.acme.example/d/checkout", title: Checkout dashboard, type: dashboard }
spec:
  type: service
  lifecycle: production
  owner: group:payments
  system: commerce
  consumesApis: ["api:payments-grpc"]
  dependsOn: ["component:payments", "component:fraud-check", "resource:postgresql:shop", "resource:redis", "resource:kafka:orders"]
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: payments
  title: Payments
  description: Card processing through Stripe and PayPal, refunds and the payments ledger.
  annotations:
    github.com/project-slug: acme/payments
    opsvorn.com/oncall-service: Payments
    opsvorn.com/tier: critical
    opsvorn.com/runbook: https://runbooks.example.com/payments
    opsvorn.com/language: go
    opsvorn.com/chat: "#payments-oncall"
  tags: [pci]
  links:
    - { url: "https://docs.acme.example/payments", title: Payments handbook, type: doc }
spec:
  type: grpc
  lifecycle: production
  owner: group:payments
  system: commerce
  providesApis: ["api:payments-grpc"]
  dependsOn: ["resource:postgresql:shop"]
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: fraud-check
  title: Fraud check
  description: Scores orders for fraud before checkout charges the card.
  annotations:
    github.com/project-slug: acme/fraud-check
    opsvorn.com/oncall-service: Payments
    opsvorn.com/tier: high
    opsvorn.com/language: python
spec:
  type: service
  lifecycle: production
  owner: group:payments
  system: commerce
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: legacy-inventory
  title: Legacy inventory
  description: The old inventory service. Checkout reserves stock itself since 2.14; remove after the migration.
  annotations:
    opsvorn.com/tier: low
    opsvorn.com/language: php
spec:
  type: service
  lifecycle: deprecated
  owner: group:payments
  system: commerce
  dependsOn: ["resource:postgresql:shop"]
---
# acme/order-worker: entity.datadog.yaml
apiVersion: v3
kind: service
metadata:
  name: order-worker
  displayName: Order worker
  description: Consumes paid orders from Kafka - stock updates and confirmation emails through SendGrid.
  owner: payments
  links:
    - { name: Source, type: repo, url: "https://github.com/acme/order-worker" }
    - { name: Runbook, type: runbook, url: "https://runbooks.example.com/order-worker" }
  contacts:
    - { name: Payments team, type: email, contact: payments@acme.example }
  tags: [async]
spec:
  lifecycle: production
  tier: high
  type: worker
  languages: [java]
  componentOf: ["system:commerce"]
  dependsOn: ["queue:kafka:orders", "datastore:postgresql:shop"]
`;

const CUSTOM_RULE = {
  name: 'Critical services answer fast',
  description: 'Tier-critical services keep their p95 latency under 800 ms over the last 24 hours.',
  scorecard: 'Acme standards',
  level: 3,
  expression: 'tier != "critical" or apm.p95 < 800',
  kinds: ['service'],
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const seed: DemoSeed = async (kit) => {
  const { api } = kit;
  const imported = await api<DefinitionImportResult>('POST', '/catalog/definitions', { content: DEFINITIONS, label: 'acme/platform-catalog', dryRun: false });
  for (const e of imported.errors) kit.log(`Catalog demo: ${e}`);
  const entities = imported.items.filter((i) => i.action !== 'skipped').length;

  try {
    const { rules } = await api<{ rules: { name: string }[] }>('GET', '/catalog/rules');
    if (!rules.some((r) => r.name === CUSTOM_RULE.name)) await api('POST', '/catalog/rules', CUSTOM_RULE);
  } catch (err) {
    kit.log(`Catalog demo: the custom scorecard rule was skipped: ${message(err)}`);
  }

  // Score now so the scorecards are not empty until the first background evaluation, then make up a
  // month of history leading to today's scores.
  try {
    await api('POST', '/catalog/scorecards/evaluate');
    await backfillHistory(kit.ctx, Date.now());
  } catch (err) {
    kit.log(`Catalog demo: scorecard history was skipped: ${message(err)}`);
  }

  return { lines: [`Catalog:      ${entities} entities from Backstage and Datadog YAML, scorecards and gaps to fix (/catalog)`] };
};

/** FNV-1a, so every run makes up the same history. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Past days for every entity scored today: one to three rules started passing over the month. */
async function backfillHistory(ctx: Ctx, now: number): Promise<void> {
  const today = await ctx.db.select().from(catalogScorecardHistory).where(eq(catalogScorecardHistory.day, dayOf(now)));
  const rows: (typeof catalogScorecardHistory.$inferInsert)[] = [];
  for (const r of today) {
    const h = hash(r.entityRef);
    const fixes = Array.from({ length: Math.min(r.passed, 1 + (h % 3)) }, (_, i) => 2 + ((h >>> (3 + i * 7)) % 26));
    for (let ago = 1; ago < HISTORY_DAYS; ago++) {
      const missing = fixes.filter((d) => d < ago).length;
      const passed = Math.max(0, r.passed - missing);
      const level = Math.max(0, r.level - (missing > 0 ? 1 : 0) - (missing > 2 ? 1 : 0));
      rows.push({ day: dayOf(now - ago * DAY), entityRef: r.entityRef, owner: r.owner, level, score: r.total ? passed / r.total : 0, passed, total: r.total });
    }
  }
  for (let i = 0; i < rows.length; i += 500) await ctx.db.insert(catalogScorecardHistory).values(rows.slice(i, i + 500)).onConflictDoNothing();
}
