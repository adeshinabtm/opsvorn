// The releases of the Acme shop over the last weeks: when each version went live and the pull requests
// it shipped. Delivery, CI, Errors, Product analytics and the incident notebooks tell one story about
// these releases, so they all read it from here.
import { createHash } from 'node:crypto';
import { DAY, HOUR, MINUTE, storyFor } from './demo-shop';

export interface DemoPull {
  number: number;
  title: string;
  author: string;
  files: string[];
  labels: string[];
  firstCommitAt: number;
  openedAt: number;
  mergedAt: number;
  branch: string;
  /** Head of the pull request's branch. */
  headSha: string;
  /** Its squash commit on main. */
  sha: string;
}

export interface DemoRelease {
  service: string;
  version: string;
  /** Repository under github.com/acme. */
  repo: string;
  at: number;
  /** Oldest merge first; the last one is the commit that was deployed. */
  pulls: DemoPull[];
  /** Set when the rollout never became healthy: what Argo CD reported. */
  failure?: string;
  note?: string;
}

/** [number, title, author, files, hours from the merge to the release, hours from the first commit to the merge, labels]. */
type Change = [number: number, title: string, author: string, files: string[], merged: number, worked: number, labels?: string[]];
/** Days before the start with the UTC time of day, or minutes after one of the story's own moments. */
type When = [days: number, hour: number, minute: number] | ((story: ReturnType<typeof storyFor>) => number);

interface ReleaseSpec {
  version: string;
  when: When;
  changes: Change[];
  failure?: string;
  note?: string;
}

const CHECKOUT = 'checkout/src/main/java/com/acme/checkout';
const WORKER = 'order-worker/src/main/java/com/acme/orders';

const HISTORY: Record<string, { repo: string; releases: ReleaseSpec[] }> = {
  'web-frontend': {
    repo: 'web-frontend',
    releases: [
      { version: '1.41.0', when: [33, 13, 5], changes: [[2748, 'Cart drawer on every page', 'Barbara Liskov', ['src/cart/CartDrawer.tsx', 'src/components/Header.tsx'], 5, 52]] },
      {
        version: '1.41.3',
        when: [20, 14, 20],
        changes: [
          [2764, 'Size guide on product pages', 'Frances Allen', ['src/components/SizeGuide.tsx', 'src/pages/products/[id].tsx'], 27, 46],
          [2766, 'Show the cart count badge on mobile', 'Margaret Hamilton', ['src/cart/CartBadge.tsx'], 22, 9],
          [2770, 'Fix sticky header on Safari', 'Barbara Liskov', ['src/components/Header.tsx'], 3, 6],
        ],
      },
      {
        version: '1.42.0',
        when: [6, 7, 10],
        changes: [
          [2788, 'Poll the order API for payment confirmation', 'Alan Turing', ['src/checkout/confirmation.ts'], 19, 31],
          [2790, 'Guard against variants without a price', 'Grace Hopper', ['src/lib/money.ts'], 17, 5],
          [2791, 'Saved carts across devices', 'Barbara Liskov', ['src/cart/savedCarts.ts', 'src/cart/merge.ts'], 15, 73],
          [2794, 'Keep the server cart when the local cart is empty', 'Barbara Liskov', ['src/cart/merge.ts', 'src/cart/merge.test.ts'], 12.5, 1.5],
        ],
      },
      {
        version: '1.42.1',
        when: [6, 21, 35],
        changes: [
          [2801, 'Disable the checkout button while an order is submitting', 'Frances Allen', ['src/cart/CheckoutButton.tsx'], 4, 7],
          [2803, 'Wait for the payment webhook again on the confirmation page', 'Alan Turing', ['src/checkout/confirmation.ts'], 0.6, 1.2, ['hotfix']],
        ],
      },
      {
        version: '1.43.0',
        when: (story) => story.frontendDeploy,
        changes: [
          [2809, 'Refactor price rounding to use Intl.NumberFormat', 'Alan Turing', ['src/lib/money.ts', 'src/lib/money.test.ts'], 26, 20],
          [2817, 'Product page redesign with sticky add-to-cart', 'Barbara Liskov', ['src/components/ProductPrice.tsx', 'src/pages/products/[id].tsx', 'src/cart/AddToCartButton.tsx'], 20, 97],
          [2821, 'Lazy-load product recommendations', 'Margaret Hamilton', ['src/components/Recommendations.tsx', 'src/pages/products/[id].tsx'], 7, 18],
          [2824, 'Track add-to-cart clicks', 'Frances Allen', ['src/analytics/track.ts', 'src/cart/AddToCartButton.tsx'], 3, 4],
        ],
      },
    ],
  },
  checkout: {
    repo: 'shop-backend',
    releases: [
      { version: '2.13.6', when: [27, 9, 45], changes: [[1131, 'Round split payments to the cent', 'Edsger Dijkstra', [`${CHECKOUT}/pricing/SplitPayment.java`], 16, 21]] },
      {
        version: '2.14.0',
        when: [21, 13, 10],
        changes: [
          [1142, 'Carts in more than one currency', 'Grace Hopper', [`${CHECKOUT}/model/Cart.java`, `${CHECKOUT}/pricing/CurrencyTable.java`], 25, 88],
          [1146, 'Idempotency keys for order placement', 'Edsger Dijkstra', [`${CHECKOUT}/api/CheckoutController.java`], 4, 27],
        ],
      },
      { version: '2.14.1', when: [17, 14, 35], changes: [[1153, 'Fix tax rounding for discounted items', 'Grace Hopper', [`${CHECKOUT}/pricing/TaxCalculator.java`], 5, 8]] },
      { version: '2.14.2', when: [11, 10, 20], changes: [[1163, 'Give up on slow coupon lookups after 200 ms', 'Edsger Dijkstra', [`${CHECKOUT}/coupons/CouponService.java`], 18, 13]] },
      { version: '2.14.3', when: [4, 9, 30], changes: [[1172, 'Upgrade to Spring Boot 3.3.5', 'Edsger Dijkstra', ['checkout/build.gradle.kts'], 17, 26]] },
      {
        version: '2.15.0',
        when: (story) => story.checkoutDeploy,
        changes: [
          [1187, 'Coupon engine v2', 'Edsger Dijkstra', [`${CHECKOUT}/pricing/PriceCalculator.java`, `${CHECKOUT}/coupons/CouponService.java`, `${CHECKOUT}/model/Coupon.java`], 22, 116],
          [
            1194,
            'Reserve inventory with SELECT … FOR UPDATE to stop overselling',
            'Grace Hopper',
            [`${CHECKOUT}/inventory/InventoryClient.java`, `${CHECKOUT}/inventory/ReservationRepository.java`, 'checkout/src/main/resources/db/migration/V42__reservation_locks.sql'],
            9,
            43,
          ],
        ],
      },
    ],
  },
  'order-worker': {
    repo: 'shop-backend',
    releases: [
      { version: '2.14.0', when: [21, 13, 14], changes: [[1144, 'Retry failed order emails with backoff', 'John Backus', [`${WORKER}/mail/OrderMailer.java`], 23, 17]] },
      { version: '2.14.1', when: [17, 14, 39], changes: [[1151, 'Send warehouse exports in batches', 'John Backus', [`${WORKER}/export/WarehouseExport.java`], 21, 34]] },
      { version: '2.14.3', when: [4, 9, 34], changes: [[1170, 'Include the delivery window in order emails', 'John Backus', [`${WORKER}/mail/OrderMailer.java`], 18, 11]] },
      {
        version: '2.15.0',
        when: (story) => story.checkoutDeploy + 2 * MINUTE,
        changes: [
          [1199, 'Shared order model 2.15', 'Edsger Dijkstra', [`${WORKER}/model/OrderModel.java`], 20, 25],
          [1201, 'Sweep expired reservations in batches', 'Grace Hopper', [`${WORKER}/sweeper/ReservationSweeper.java`], 8, 15],
        ],
      },
    ],
  },
  payments: {
    repo: 'payments',
    releases: [
      {
        version: '1.30.0',
        when: [25, 12, 15],
        changes: [
          [409, 'Apple Pay', 'Donald Knuth', ['internal/wallets/applepay.go'], 22, 141],
          [412, 'Store the network token of saved cards', 'Ada Lovelace', ['internal/cards/token.go'], 3, 30],
        ],
      },
      { version: '1.30.1', when: [19, 9, 15], changes: [[417, 'Never capture a charge twice when the client retries', 'Donald Knuth', ['internal/stripe/capture.go'], 15, 6]] },
      { version: '1.30.2', when: [14, 15, 30], changes: [[423, 'Log the decline code of failed charges', 'Ada Lovelace', ['internal/stripe/errors.go'], 5, 12]] },
      { version: '1.31.0', when: [9, 9, 20], changes: [[431, 'Retry Stripe charges on idempotent errors', 'Donald Knuth', ['internal/stripe/client.go', 'internal/stripe/client_test.go'], 16, 38]] },
    ],
  },
  search: {
    repo: 'search',
    releases: [
      { version: '0.19.2', when: [24, 11, 5], changes: [[571, 'Tolerate typos in brand names', 'Katherine Johnson', ['search/analysis/brands.py'], 19, 47]] },
      { version: '0.19.3', when: [15, 13, 50], changes: [[584, 'Rank products that are in stock first', 'Katherine Johnson', ['search/ranking/stock.py'], 4, 22]] },
      {
        version: '0.19.4',
        when: [5, 2, 8],
        changes: [
          [598, 'Tune Elasticsearch client timeouts', 'Katherine Johnson', ['search/backends/elastic.py'], 11, 7],
          [601, 'Generate product slugs in the database', 'Alan Turing', ['search/migrations/0042_products_slugs.py', 'search/models/product.py'], 9, 29],
        ],
        note: 'Products table rebuilt with generated slugs (migration 0042)',
      },
    ],
  },
  catalog: {
    repo: 'catalog',
    releases: [
      { version: '5.1.2', when: [23, 14, 0], changes: [[702, 'Cache category trees in Redis', 'Margaret Hamilton', ['internal/categories/cache.go'], 6, 24]] },
      { version: '5.1.3', when: [13, 9, 15], changes: [[709, 'Paginate the variants endpoint', 'Barbara Liskov', ['internal/api/variants.go'], 17, 19]] },
      {
        version: '5.2.0',
        when: [10, 13, 25],
        changes: [
          [716, 'Publish price changes to Kafka', 'Margaret Hamilton', ['internal/events/prices.go'], 26, 64],
          [718, 'Variant images in the product API', 'Barbara Liskov', ['internal/api/products.go'], 4, 21],
        ],
      },
    ],
  },
  'api-gateway': {
    repo: 'api-gateway',
    releases: [
      { version: '3.8.0', when: [18, 10, 40], changes: [[318, 'Rate limits per API key', 'Frances Allen', ['internal/ratelimit/keys.go'], 20, 55]] },
      {
        version: '3.8.1',
        when: [12, 9, 5],
        changes: [[323, 'Read TLS settings from the gateway config', 'Frances Allen', ['internal/config/tls.go'], 15, 16]],
        failure: 'Rollout stopped after 5 min: 1 of 2 pods in CrashLoopBackOff (TLS_CERT_PATH is not set). Version 3.8.0 keeps serving.',
      },
      { version: '3.8.2', when: [12, 11, 40], changes: [[325, 'Use the mounted certificate when TLS_CERT_PATH is not set', 'Frances Allen', ['internal/config/tls.go', 'internal/config/tls_test.go'], 0.5, 1.4]] },
    ],
  },
  recommendations: {
    repo: 'recommendations',
    releases: [
      { version: '2.3.0', when: [20, 9, 30], changes: [[88, 'Serve the two-tower ranking model', 'Ada Lovelace', ['recommendations/models/two_tower.py'], 18, 132]] },
      { version: '2.3.1', when: [7, 13, 45], changes: [[93, 'Cache embeddings of the 5,000 most viewed products', 'Katherine Johnson', ['recommendations/cache.py'], 5, 23]] },
    ],
  },
};

export const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const branchOf = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .split('-')
    .filter(Boolean)
    .slice(0, 5)
    .join('-');

export const repoUrl = (repo: string) => `https://github.com/acme/${repo}`;

/** A pull request of the shop; `at` is when it was merged (or last pushed to, while it is open). */
export function demoPull(repo: string, [number, title, author, files, , worked, labels = []]: Change, at: number): DemoPull {
  return {
    number,
    title,
    author,
    files,
    labels,
    firstCommitAt: at - worked * HOUR,
    openedAt: at - worked * 0.7 * HOUR,
    mergedAt: at,
    branch: branchOf(title),
    headSha: sha1(`${repo}#${number}:head`),
    sha: sha1(`${repo}#${number}`),
  };
}

const goneLive = (start: number, when: When) =>
  typeof when === 'function' ? when(storyFor(start)) : Math.floor(start / DAY) * DAY - when[0] * DAY + when[1] * HOUR + when[2] * MINUTE;

/** Every release of the shop, oldest first. */
export function demoReleases(start: number): DemoRelease[] {
  return Object.entries(HISTORY)
    .flatMap(([service, { repo, releases }]) =>
      releases.map(({ version, when, changes, failure, note }) => {
        const at = goneLive(start, when);
        const pulls = changes.map((c) => demoPull(repo, c, at - c[4] * HOUR)).sort((a, b) => a.mergedAt - b.mergedAt);
        return { service, version, repo, at, pulls, failure, note };
      }),
    )
    .sort((a, b) => a.at - b.at);
}

/** When a release of the shop went live. */
export function releasedAt(start: number, service: string, version: string): number {
  const release = HISTORY[service]?.releases.find((r) => r.version === version);
  if (!release) throw new Error(`The demo has no release ${service} ${version}`);
  return goneLive(start, release.when);
}

/** Pull requests without a release: a merged fix for the Elasticsearch timeouts, and two open ones for the regressions of today's releases. */
export const demoUnreleased = (start: number): { merged: Array<{ repo: string; pull: DemoPull }>; open: Array<{ repo: string; pull: DemoPull }> } => ({
  merged: [
    { repo: 'search', pull: demoPull('search', [612, 'Raise the Elasticsearch client timeout and add a circuit breaker', 'Katherine Johnson', ['search/backends/elastic.py'], 0, 26], start - 21 * HOUR) },
  ],
  open: [
    { repo: 'web-frontend', pull: demoPull('web-frontend', [2836, 'Guard ProductPrice against variants without a price', 'Grace Hopper', ['src/components/ProductPrice.tsx'], 0, 0.6], start - 24 * MINUTE) },
    { repo: 'shop-backend', pull: demoPull('shop-backend', [1207, 'Handle orders without an active coupon', 'Edsger Dijkstra', ['checkout/src/main/java/com/acme/checkout/pricing/PriceCalculator.java'], 0, 1.1], start - 31 * MINUTE) },
  ],
});

/** The quality check that failed checkout 2.15.0, and how long after the deployment it did. */
export const CHECKOUT_GATE = { run: '7d1f0a52-3c84-4e0b-9a5e-5b2f6c1d8e90', rule: 'New version is as good as the last', after: 7 * MINUTE };
