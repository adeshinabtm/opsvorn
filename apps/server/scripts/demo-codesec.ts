// Code security demo (/code-security): two Acme repositories with three weeks of scans, so the page
// opens on a real backlog instead of an empty state.
//
// acme/checkout (TypeScript, Express; built into the web-frontend service)
//   21 days ago   First scan: an SSRF in the webhook tester, MD5 password hashes in the legacy login,
//                 an open redirect after sign-in, a Stripe test key hard-coded as a fallback and a
//                 permissive CORS policy suppressed inline with a reason.
//    9 days ago   /search ships with a SQL injection (critical; GET /search serves production
//                 traffic; now past its 7-day SLA). The open redirect is fixed and the session
//                 cookie loses HttpOnly.
//    4 days ago   A Semgrep SARIF log for the same commit is imported next to Opsvorn's own results.
//    3 days ago   Grace marks Semgrep's CSRF finding a false positive and assigns the SQL injection
//                 to Ada, who comments on the fix.
//    2 hours ago  PR #482 "Add order export endpoint" adds a path traversal: the gate fails.
//
// acme/payments (Go; the payments service)
//    6 days ago   First scan, with git history: a SQL injection in the refunds handler (critical, due
//                 tomorrow), TLS verification turned off in the Stripe client, MD5 idempotency keys in
//                 the Charge RPC (production traffic), net/http/pprof imported (Katherine accepts the
//                 risk for 30 days: it listens on loopback only) and an AWS key pair committed to
//                 deploy/terraform.tfvars and deleted a commit later, still in the history.
//
// Alerting ends on: critical findings in code that serves production traffic notify the ops
// channel. Once the shop's traffic arrives, the context loop maps the /search SQL injection to live
// requests and sends that one notice.
//
// Each step runs now and is then moved back to its place in the story, so every row is what a real
// scan writes. Secret-shaped values are generated at run time: this file contains none.
import { createHash } from 'node:crypto';
import { and, gte, inArray, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { codesecFindingEvents, codesecFindings, codesecRepos, codesecScans } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { refreshAllContexts } from '../src/security/code/context';
import { fromFileMap } from '../src/security/code/files';
import { drainScans, type ScanInput, type ScanRequest, submitScan } from '../src/security/code/scan';
import { saveCodeSecSettings } from '../src/security/code/settings';
import { type Actor, addComment, listFindings, updateFindings, updateRepo } from '../src/security/code/store';
import type { CodeScanSubmitResult, GateResult } from '../src/shared/codesec';
import type { DemoKit, DemoSeed } from './demo-kit';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const CHECKOUT = 'acme/checkout';
export const PAYMENTS = 'acme/payments';
const PR = 482;
const PR_BRANCH = 'feature/order-export';

// ------------------------------------------------------------------ fake credentials

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGITS = '0123456789';
const ALNUM = `${UPPER}abcdefghijklmnopqrstuvwxyz${DIGITS}`;

/** Seeded xorshift32 strings: the same fake credentials on every run, high entropy within each. */
function makeRand(seed: number) {
  let x = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
  return (len: number, alphabet = ALNUM): string => {
    let s = '';
    while (s.length < len) s += alphabet[next() % alphabet.length];
    return s;
  };
}

export interface DemoSecrets {
  stripe: string;
  awsKeyId: string;
  awsSecret: string;
}

/** Credentials that look real to the detectors, assembled here so no literal one is ever committed. */
export function demoSecrets(): DemoSecrets {
  const rand = makeRand(PR);
  return { stripe: 'sk_test_' + rand(24), awsKeyId: 'AKIA' + rand(16, UPPER + DIGITS), awsSecret: rand(40, `${ALNUM}+/`) };
}

/** A stable 40-hex commit id per label (sha256, so the seed itself trips no weak-hash rule). */
const commitOf = (label: string) => createHash('sha256').update(`acme-demo:${label}`).digest('hex').slice(0, 40);

// ------------------------------------------------------------------ acme/checkout sources

/** Drops the newline after the opening backtick. */
const src = (code: string) => code.replace(/^\n/, '');

export type CheckoutStage = 'initial' | 'search' | 'export';

const PACKAGE_JSON = src(`
{
  "name": "checkout",
  "version": "2.14.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc -p .",
    "start": "node dist/server.js"
  },
  "dependencies": {
    "cors": "^2.8.5",
    "express": "^4.19.2",
    "pg": "^8.11.5"
  },
  "devDependencies": {
    "@types/cors": "^2.8.17",
    "@types/express": "^4.17.21",
    "@types/pg": "^8.11.6",
    "typescript": "^5.4.5"
  }
}
`);

const SERVER_TS = src(`
import { app } from './app';
import { config } from './config';

app.listen(config.port, () => {
  console.log(\`checkout listening on :\${config.port}\`);
});
`);

const configTs = (stripeKey: string) =>
  src(`
export const config = {
  port: Number(process.env.PORT ?? 8080),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://localhost:5432/checkout',
  // Fallback for local development. TODO: remove once every environment sets STRIPE_KEY.
  stripeKey: process.env.STRIPE_KEY ?? '${stripeKey}',
};
`);

const DB_TS = src(`
import pg from 'pg';
import { config } from './config';

export const db = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
`);

function appTs(stage: CheckoutStage): string {
  const search = stage !== 'initial';
  const exports = stage === 'export';
  return src(`
import cors from 'cors';
import express from 'express';
import { accountRoutes } from './routes/account';
import { authRoutes } from './routes/auth';
${exports ? "import { exportRoutes } from './routes/exports';\n" : ''}${search ? "import { searchRoutes } from './routes/search';\n" : ''}import { webhookRoutes } from './routes/webhooks';

export const app = express();

app.use(express.json({ limit: '100kb' }));
// opsvorn-ignore[js.cors-permissive]: partners embed the public product feed; no cookies cross origins
app.use(cors());

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

authRoutes(app);
accountRoutes(app);
${search ? 'searchRoutes(app);\n' : ''}${exports ? 'exportRoutes(app);\n' : ''}webhookRoutes(app);
`);
}

const authTs = (sessions: boolean) =>
  src(`
import crypto from 'node:crypto';
import type { Express } from 'express';
import { db } from '../db';
${sessions ? "import { startSession } from '../lib/session';\n" : ''}
export function authRoutes(app: Express): void {
  app.post('/api/login', async (req, res) => {
    const { email, password } = req.body;
    const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email = $1', [email]);
    // Accounts migrated from the 2016 shop still store unsalted MD5 hashes.
    const hash = crypto.createHash('md5').update(password).digest('hex');
    if (!rows[0] || rows[0].password_hash !== hash) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
${sessions ? '    await startSession(res, rows[0].id);\n' : ''}    res.json({ userId: rows[0].id });
  });
}
`);

const ACCOUNT_V1 = src(`
import type { Express } from 'express';

export function accountRoutes(app: Express): void {
  // After sign-in, send the shopper back to the page they came from.
  app.get('/account/continue', (req, res) => {
    const next = req.query.next as string;
    res.redirect(next || '/account');
  });
}
`);

const ACCOUNT_V2 = src(`
import type { Express } from 'express';
import { safeRedirect } from '../lib/urls';

export function accountRoutes(app: Express): void {
  // After sign-in, send the shopper back to the page they came from.
  app.get('/account/continue', (req, res) => {
    res.redirect(safeRedirect(req.query.next, '/account'));
  });
}
`);

const URLS_TS = src(`
/** Same-site paths only: "/orders/42" is kept, "//evil.example" and "https://evil.example" are not. */
export function safeRedirect(target: unknown, fallback: string): string {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//')) return fallback;
  return target;
}
`);

const WEBHOOKS_TS = src(`
import type { Express } from 'express';

export function webhookRoutes(app: Express): void {
  // "Send test event" in the merchant dashboard posts a sample order to the merchant's endpoint.
  app.post('/api/webhooks/test', async (req, res) => {
    const target = req.body.url;
    const reply = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'order.created', test: true }),
    });
    res.json({ status: reply.status });
  });
}
`);

const MONEY_TS = src(`
export function formatCents(cents: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}

export function sumCents(items: Array<{ priceCents: number; quantity: number }>): number {
  return items.reduce((total, item) => total + item.priceCents * item.quantity, 0);
}
`);

const SEARCH_TS = src(`
import type { Express } from 'express';
import { db } from '../db';

export function searchRoutes(app: Express): void {
  app.get('/search', async (req, res) => {
    const q = req.query.q;
    const limit = Math.min(Number(req.query.limit ?? 20), 100);
    const { rows } = await db.query("SELECT id, name, price_cents FROM products WHERE name ILIKE '%" + q + "%' ORDER BY name LIMIT " + limit);
    res.json({ items: rows });
  });
}
`);

const SESSION_TS = src(`
import crypto from 'node:crypto';
import type { Response } from 'express';
import { db } from '../db';

const WEEK_MS = 7 * 24 * 3600 * 1000;

export async function startSession(res: Response, userId: string): Promise<void> {
  const sessionId = crypto.randomBytes(24).toString('base64url');
  await db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, now() + interval '7 days')", [sessionId, userId]);
  // The mini cart reads the session id from document.cookie.
  res.cookie('sid', sessionId, { httpOnly: false, secure: true, sameSite: 'lax', maxAge: WEEK_MS });
}
`);

const EXPORTS_TS = src(`
import fs from 'node:fs';
import type { Express } from 'express';

export function exportRoutes(app: Express): void {
  // Finance downloads the nightly order exports (orders-<date>.csv) from the back office.
  app.get('/api/exports/:name', (req, res) => {
    fs.readFile('/srv/exports/' + req.params.name, (err, data) => {
      if (err) {
        res.status(404).json({ error: 'No such export' });
        return;
      }
      res.type('text/csv').send(data);
    });
  });
}
`);

/** The checkout repository at each point of the story. */
export function checkoutFiles(stage: CheckoutStage, secrets: DemoSecrets): Record<string, string> {
  const later = stage !== 'initial';
  return {
    'package.json': PACKAGE_JSON,
    'src/server.ts': SERVER_TS,
    'src/config.ts': configTs(secrets.stripe),
    'src/db.ts': DB_TS,
    'src/app.ts': appTs(stage),
    'src/routes/auth.ts': authTs(later),
    'src/routes/account.ts': later ? ACCOUNT_V2 : ACCOUNT_V1,
    'src/routes/webhooks.ts': WEBHOOKS_TS,
    'src/lib/money.ts': MONEY_TS,
    ...(later ? { 'src/routes/search.ts': SEARCH_TS, 'src/lib/urls.ts': URLS_TS, 'src/lib/session.ts': SESSION_TS } : {}),
    ...(stage === 'export' ? { 'src/routes/exports.ts': EXPORTS_TS } : {}),
  };
}

// ------------------------------------------------------------------ acme/payments sources

/** Go is written here with four-space indents and stored with tabs, as gofmt writes it. */
const go = (code: string) => src(code).replace(/^(?: {4})+/gm, (m) => '\t'.repeat(m.length / 4));

const GO_MOD = go(`
module github.com/acme/payments

go 1.22

require (
    github.com/lib/pq v1.10.9
    google.golang.org/grpc v1.64.0
    google.golang.org/protobuf v1.34.1
)
`);

const MAIN_GO = go(`
package main

import (
    "database/sql"
    "log"
    "net"
    "net/http"
    _ "net/http/pprof"
    "os"

    _ "github.com/lib/pq"
    "google.golang.org/grpc"

    pb "github.com/acme/payments/gen/payments/v1"
    "github.com/acme/payments/internal/server"
)

func main() {
    db, err := sql.Open("postgres", os.Getenv("DATABASE_URL"))
    if err != nil {
        log.Fatal(err)
    }
    srv := server.New(db)

    // Profiles are served on loopback only: read them through kubectl port-forward.
    go func() {
        log.Println(http.ListenAndServe("127.0.0.1:6060", nil))
    }()

    mux := http.NewServeMux()
    mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
        w.WriteHeader(http.StatusOK)
    })
    mux.HandleFunc("POST /v1/refunds", srv.Refund)
    go func() {
        log.Fatal(http.ListenAndServe(":8080", mux))
    }()

    lis, err := net.Listen("tcp", ":9090")
    if err != nil {
        log.Fatal(err)
    }
    g := grpc.NewServer()
    pb.RegisterPaymentServiceServer(g, srv)
    log.Fatal(g.Serve(lis))
}
`);

const SERVER_GO = go(`
package server

import (
    "database/sql"

    pb "github.com/acme/payments/gen/payments/v1"
    "github.com/acme/payments/internal/stripe"
)

// Server implements the PaymentService gRPC API and the refunds endpoint of the support console.
type Server struct {
    pb.UnimplementedPaymentServiceServer
    db     *sql.DB
    stripe *stripe.Client
}

func New(db *sql.DB) *Server {
    return &Server{db: db, stripe: stripe.NewClient()}
}
`);

const CHARGE_GO = go(`
package server

import (
    "context"
    "crypto/md5"
    "encoding/hex"
    "strconv"

    pb "github.com/acme/payments/gen/payments/v1"
)

// Charge captures a card payment. A retry with the same order and amount reuses the first charge.
func (s *Server) Charge(ctx context.Context, req *pb.ChargeRequest) (*pb.ChargeResponse, error) {
    sum := md5.Sum([]byte(req.OrderId + ":" + strconv.FormatInt(req.AmountCents, 10)))
    key := hex.EncodeToString(sum[:])
    id, err := s.stripe.Charge(ctx, key, req.AmountCents, req.Currency)
    if err != nil {
        return nil, err
    }
    return &pb.ChargeResponse{ChargeId: id}, nil
}
`);

const REFUND_GO = go(`
package server

import (
    "encoding/json"
    "net/http"
)

// Refund handles POST /v1/refunds?charge_id=ch_123 from the support console.
func (s *Server) Refund(w http.ResponseWriter, r *http.Request) {
    chargeID := r.URL.Query().Get("charge_id")
    var amount int64
    err := s.db.QueryRow("SELECT amount_cents FROM charges WHERE status = 'captured' AND id = '" + chargeID + "'").Scan(&amount)
    if err != nil {
        http.Error(w, "charge not found", http.StatusNotFound)
        return
    }
    if _, err := s.db.Exec("UPDATE charges SET status = 'refunded' WHERE id = $1", chargeID); err != nil {
        http.Error(w, "refund failed", http.StatusInternalServerError)
        return
    }
    w.Header().Set("Content-Type", "application/json")
    json.NewEncoder(w).Encode(map[string]any{"chargeId": chargeID, "refundedCents": amount})
}
`);

const STRIPE_GO = go(`
package stripe

import (
    "context"
    "crypto/tls"
    "encoding/json"
    "net/http"
    "net/url"
    "os"
    "strconv"
    "strings"
    "time"
)

// Client calls the Stripe API through the egress proxy.
type Client struct {
    http *http.Client
    base string
}

func NewClient() *Client {
    // TODO(PAY-212): the staging egress proxy presents a self-signed certificate; trust its CA instead.
    transport := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}
    return &Client{http: &http.Client{Transport: transport, Timeout: 10 * time.Second}, base: "https://api.stripe.com"}
}

// Charge creates a charge. Stripe returns the first charge again when an idempotency key is reused.
func (c *Client) Charge(ctx context.Context, idempotencyKey string, amountCents int64, currency string) (string, error) {
    form := url.Values{"amount": {strconv.FormatInt(amountCents, 10)}, "currency": {currency}}
    req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/v1/charges", strings.NewReader(form.Encode()))
    if err != nil {
        return "", err
    }
    req.SetBasicAuth(os.Getenv("STRIPE_KEY"), "")
    req.Header.Set("Idempotency-Key", idempotencyKey)
    req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
    res, err := c.http.Do(req)
    if err != nil {
        return "", err
    }
    defer res.Body.Close()
    var out struct{ ID string }
    if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
        return "", err
    }
    return out.ID, nil
}
`);

export function paymentsFiles(): Record<string, string> {
  return {
    'go.mod': GO_MOD,
    'cmd/payments/main.go': MAIN_GO,
    'internal/server/server.go': SERVER_GO,
    'internal/server/charge.go': CHARGE_GO,
    'internal/server/refund.go': REFUND_GO,
    'internal/stripe/client.go': STRIPE_GO,
  };
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const gitDate = (ms: number) => {
  const d = new Date(ms);
  return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${d.toISOString().slice(11, 19)} ${d.getUTCFullYear()} +0000`;
};

/**
 * `git log -p` of acme/payments, newest first: Terraform variables with an AWS key pair were
 * committed, then deleted a commit later. The key pair is gone from the tree but not from history.
 */
export function paymentsHistory(secrets: DemoSecrets, start: number): string {
  const tfvars = ['region                = "us-east-1"', 'cluster               = "payments-prod"', `aws_access_key_id     = "${secrets.awsKeyId}"`, `aws_secret_access_key = "${secrets.awsSecret}"`];
  return [
    `commit ${commitOf('payments-remove-tfvars')}`,
    'Author: Katherine Johnson <katherine@acme.example>',
    `Date:   ${gitDate(start - 44 * DAY)}`,
    '',
    '    Read deploy credentials from the secrets manager',
    '',
    'diff --git a/deploy/terraform.tfvars b/deploy/terraform.tfvars',
    'deleted file mode 100644',
    'index 5e1c309..0000000',
    '--- a/deploy/terraform.tfvars',
    '+++ /dev/null',
    '@@ -1,4 +0,0 @@',
    ...tfvars.map((l) => `-${l}`),
    '',
    `commit ${commitOf('payments-add-tfvars')}`,
    'Author: Alan Turing <alan@acme.example>',
    `Date:   ${gitDate(start - 45 * DAY)}`,
    '',
    '    Add Terraform variables for the payments cluster',
    '',
    'diff --git a/deploy/terraform.tfvars b/deploy/terraform.tfvars',
    'new file mode 100644',
    'index 0000000..5e1c309',
    '--- /dev/null',
    '+++ b/deploy/terraform.tfvars',
    '@@ -0,0 +1,4 @@',
    ...tfvars.map((l) => `+${l}`),
    '',
  ].join('\n');
}

// ------------------------------------------------------------------ Semgrep SARIF

interface SemgrepRule {
  id: string;
  name: string;
  short: string;
  help: string;
  level: 'error' | 'warning';
  tags: string[];
}

const SEMGREP_RULES: SemgrepRule[] = [
  {
    id: 'javascript.express.security.injection.tainted-sql-string.tainted-sql-string',
    name: 'Tainted SQL string',
    short: 'User input is concatenated into a SQL query.',
    help: 'Request data flows into a SQL string built with concatenation. Pass values as bind parameters ($1, $2) so the database never parses them as SQL.',
    level: 'error',
    tags: ['CWE-89: Improper Neutralization of Special Elements used in an SQL Command', 'OWASP-A03:2021 - Injection', 'security'],
  },
  {
    id: 'javascript.lang.security.audit.md5-used-as-password.md5-used-as-password',
    name: 'MD5 used as password hash',
    short: 'Passwords are hashed with MD5.',
    help: 'MD5 is fast to compute, so stolen hashes can be brute-forced. Hash passwords with a slow, salted function such as bcrypt, scrypt or Argon2.',
    level: 'warning',
    tags: ['CWE-327: Use of a Broken or Risky Cryptographic Algorithm', 'OWASP-A02:2021 - Cryptographic Failures', 'security'],
  },
  {
    id: 'javascript.express.security.audit.express-check-csurf-middleware-usage.express-check-csurf-middleware-usage',
    name: 'Express app without CSRF middleware',
    short: 'No CSRF protection is installed on this Express app.',
    help: 'Without CSRF tokens or equivalent checks, another site can submit state-changing requests with the user’s cookies. Add CSRF middleware, or rely on SameSite cookies with JSON-only endpoints.',
    level: 'warning',
    tags: ['CWE-352: Cross-Site Request Forgery (CSRF)', 'OWASP-A01:2021 - Broken Access Control', 'security'],
  },
];

/** Region of the first line of `path` containing `needle`, with that line as the snippet. */
function regionOf(files: Record<string, string>, path: string, needle: string, ofNeedle = false) {
  const lines = (files[path] ?? '').split('\n');
  const i = lines.findIndex((l) => l.includes(needle));
  if (i < 0) throw new Error(`"${needle}" is not in ${path}`);
  const text = lines[i]!;
  const col = ofNeedle ? text.indexOf(needle) + 1 : text.length - text.trimStart().length + 1;
  const end = ofNeedle ? col + needle.length : text.length + 1;
  return { startLine: i + 1, startColumn: col, endLine: i + 1, endColumn: end, snippet: { text: ofNeedle ? needle : text.trim() } };
}

const physical = (path: string, region: ReturnType<typeof regionOf>) => ({ physicalLocation: { artifactLocation: { uri: path, uriBaseId: '%SRCROOT%' }, region } });
const matchId = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex');

/** What `semgrep scan --sarif` reports for the checkout repository at the search commit. */
export function semgrepSarif(files: Record<string, string>): unknown {
  const result = (rule: number, path: string, needle: string, message: string, extra: Record<string, unknown> = {}) => {
    const r = SEMGREP_RULES[rule]!;
    return {
      ruleId: r.id,
      ruleIndex: rule,
      level: r.level,
      message: { text: message },
      locations: [physical(path, regionOf(files, path, needle))],
      fingerprints: { 'matchBasedId/v1': matchId(r.id, path, needle) },
      properties: {},
      ...extra,
    };
  };
  const search = 'src/routes/search.ts';
  const sink = 'await db.query("SELECT';
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Semgrep OSS',
            semanticVersion: '1.78.0',
            informationUri: 'https://semgrep.dev',
            rules: SEMGREP_RULES.map((r) => ({
              id: r.id,
              name: r.name,
              shortDescription: { text: r.short },
              fullDescription: { text: r.help },
              help: { text: r.help, markdown: r.help },
              helpUri: `https://semgrep.dev/r/${r.id}`,
              defaultConfiguration: { level: r.level },
              properties: { precision: 'very-high', tags: r.tags },
            })),
          },
        },
        results: [
          result(0, search, sink, 'User input from req.query.q reaches a SQL string built with concatenation. Use a parameterized query instead.', {
            codeFlows: [
              {
                threadFlows: [
                  {
                    locations: [
                      { location: { ...physical(search, regionOf(files, search, 'req.query.q', true)), message: { text: 'Source: req.query.q' } }, kinds: ['source'] },
                      { location: { ...physical(search, regionOf(files, search, 'const q = req.query.q', true)), message: { text: 'Assigned to q' } } },
                      { location: { ...physical(search, regionOf(files, search, sink)), message: { text: 'Sink: db.query()' } }, kinds: ['sink'] },
                    ],
                  },
                ],
              },
            ],
          }),
          result(1, 'src/routes/auth.ts', "createHash('md5')", 'The password is hashed with MD5. Use bcrypt, scrypt or Argon2.'),
          result(2, 'src/app.ts', 'export const app = express();', 'This Express app has no CSRF middleware. Add csurf-style tokens or verify SameSite cookies and JSON-only state changes.'),
        ],
        columnKind: 'utf16CodeUnits',
      },
    ],
  };
}

// ------------------------------------------------------------------ backdating

/**
 * Moves everything a story step wrote to the demo repositories (stamped at or after `since`) back
 * by `ms`. SLA due dates move with first-seen times; findings that inherited an older first-seen
 * time from another branch keep both.
 */
async function backdate(ctx: Ctx, repoIds: string[], since: Date, ms: number): Promise<void> {
  if (!repoIds.length || ms <= 0) return;
  const at = since.toISOString();
  const secs = ms / 1000;
  const back = (col: AnyPgColumn) => sql`${col} - make_interval(secs => ${secs}::double precision)`;
  const shift = (col: AnyPgColumn) => sql`case when ${col} >= ${at}::timestamptz then ${back(col)} else ${col} end`;
  const S = codesecScans;
  const F = codesecFindings;
  const gates = await ctx.db
    .select({ id: S.id, gate: S.gate })
    .from(S)
    .where(and(inArray(S.repoId, repoIds), gte(S.createdAt, since)));
  await ctx.db
    .update(S)
    .set({ createdAt: shift(S.createdAt), startedAt: shift(S.startedAt), finishedAt: shift(S.finishedAt) })
    .where(inArray(S.repoId, repoIds));
  await ctx.db
    .update(F)
    .set({
      slaDueAt: sql`case when ${F.firstSeenAt} >= ${at}::timestamptz then ${back(F.slaDueAt)} else ${F.slaDueAt} end`,
      firstSeenAt: shift(F.firstSeenAt),
      lastSeenAt: shift(F.lastSeenAt),
      fixedAt: shift(F.fixedAt),
      createdAt: shift(F.createdAt),
      updatedAt: shift(F.updatedAt),
    })
    .where(inArray(F.repoId, repoIds));
  await ctx.db
    .update(codesecFindingEvents)
    .set({ createdAt: shift(codesecFindingEvents.createdAt) })
    .where(inArray(codesecFindingEvents.findingId, ctx.db.select({ id: F.id }).from(F).where(inArray(F.repoId, repoIds))));
  await ctx.db
    .update(codesecRepos)
    .set({ createdAt: shift(codesecRepos.createdAt), updatedAt: shift(codesecRepos.updatedAt), contextAt: shift(codesecRepos.contextAt) })
    .where(inArray(codesecRepos.id, repoIds));
  for (const { id, gate } of gates) {
    const g = gate as GateResult | null;
    const t = g?.evaluatedAt ? Date.parse(g.evaluatedAt) : NaN;
    if (!g || !Number.isFinite(t)) continue;
    await ctx.db
      .update(S)
      .set({ gate: { ...g, evaluatedAt: new Date(t - ms).toISOString() } as never })
      .where(inArray(S.id, [id]));
  }
}

// ------------------------------------------------------------------ the story

export const seed: DemoSeed = async (kit) => {
  try {
    return await tell(kit);
  } catch (err) {
    kit.log(`Code security demo skipped: ${errorMessage(err)}`);
    return undefined;
  }
};

async function tell(kit: DemoKit) {
  const { ctx } = kit;
  const now = Date.now();
  const secrets = demoSecrets();
  const { people } = kit.story;
  const actor = (p: { id: string; name?: string }, name: string): Actor => ({ userId: p.id, name: p.name ?? name });
  const ada = actor(people.ada, 'Ada Lovelace');
  const grace = actor(people.grace, 'Grace Hopper');
  const katherine = actor(people.katherine, 'Katherine Johnson');
  const repoIds: string[] = [];

  /** Runs one step of the story now, then moves what it wrote back to `ago` before now. */
  const step = async <T>(ago: number, fn: () => Promise<T>): Promise<T> => {
    const since = new Date(Date.now() - 2000);
    const out = await fn();
    await drainScans(ctx);
    await backdate(ctx, repoIds, since, since.getTime() - (now - ago));
    return out;
  };
  const scan = async (req: Omit<ScanRequest, 'source'>, input: ScanInput, userId: string | null = null): Promise<CodeScanSubmitResult> => {
    const out = await submitScan(ctx, { ...req, source: 'demo' }, input, { userId, wait: true });
    for (const s of out.scans) if (!repoIds.includes(s.repoId)) repoIds.push(s.repoId);
    return out;
  };
  const files = (map: Record<string, string>): ScanInput => ({ kind: 'files', intake: fromFileMap(map) });
  const checkoutUrl = 'https://github.com/acme/checkout';
  const paymentsUrl = 'https://github.com/acme/payments';
  const c1 = commitOf('checkout-1');
  const c2 = commitOf('checkout-2');

  const checkoutId = await step(21 * DAY, async () => {
    const out = await scan({ repo: CHECKOUT, url: checkoutUrl, branch: 'main', defaultBranch: 'main', commit: c1 }, files(checkoutFiles('initial', secrets)));
    const id = out.scans[0]!.repoId;
    await updateRepo(ctx, id, { services: ['web-frontend'], team: 'storefront' });
    return id;
  });

  await step(9 * DAY, () => scan({ repo: CHECKOUT, branch: 'main', commit: c2 }, files(checkoutFiles('search', secrets))));

  const paymentsId = await step(6 * DAY, async () => {
    const out = await scan(
      { repo: PAYMENTS, url: paymentsUrl, branch: 'main', defaultBranch: 'main', commit: commitOf('payments-1') },
      { kind: 'files', intake: fromFileMap(paymentsFiles()), history: paymentsHistory(secrets, now) },
    );
    const id = out.scans[0]!.repoId;
    await updateRepo(ctx, id, { services: ['payments'], team: 'payments' });
    return id;
  });

  await step(4 * DAY, () => scan({ repo: CHECKOUT, branch: 'main', commit: c2 }, { kind: 'sarif', doc: semgrepSarif(checkoutFiles('search', secrets)) }, people.ada.id));

  await step(3 * DAY, async () => {
    const one = async (repoId: string, ruleId: string) => (await listFindings(ctx, { repoId, ruleId, limit: 1 })).items[0];
    const csrf = await one(checkoutId, SEMGREP_RULES[2]!.id);
    if (csrf) {
      await updateFindings(
        ctx,
        [csrf.id],
        { ignore: { reason: 'false_positive', comment: 'The session cookie is SameSite=Lax and every state change is a JSON POST, so a cross-site form cannot reach it.' } },
        grace,
      );
    }
    const sqli = await one(checkoutId, 'js.sql-injection');
    if (sqli) {
      await updateFindings(ctx, [sqli.id], { assigneeId: people.ada.id }, grace);
      await addComment(ctx, sqli.id, 'Moving /search to a parameterized query (ILIKE $1, LIMIT $2). The fix is in review.', ada);
    }
    const pprof = await one(paymentsId, 'go.pprof-exposed');
    if (pprof) {
      await updateFindings(
        ctx,
        [pprof.id],
        {
          ignore: {
            reason: 'accepted_risk',
            comment: 'pprof only listens on 127.0.0.1:6060 and is read through kubectl port-forward. Revisit when the debug listener moves to the sidecar.',
            until: new Date(now + 27 * DAY).toISOString(),
          },
        },
        katherine,
      );
    }
  });

  const pr = await step(2 * HOUR, () =>
    scan(
      { repo: CHECKOUT, branch: PR_BRANCH, commit: commitOf('checkout-pr-482'), baseBranch: 'main', baseCommit: c2, pr: PR, prTitle: 'Add order export endpoint' },
      files(checkoutFiles('export', secrets)),
    ),
  );

  await refreshAllContexts(ctx);
  await saveCodeSecSettings(ctx, {
    alert: { enabled: true, mode: 'notify', channelIds: [kit.story.opsChannelId], minSeverity: 'critical', productionOnly: true },
  });

  const all = await listFindings(ctx, { limit: 500 });
  const critical = all.items.filter((f) => f.severity === 'critical').length;
  const secretCount = all.items.filter((f) => f.kind === 'secret').length;
  const gate = pr.gate?.status === 'failed' ? 'fails its gate' : `gate ${pr.gate?.status ?? 'pending'}`;
  return {
    lines: [
      `Code security: ${repoIds.length} repositories, ${all.total} open findings (${critical} critical, ${secretCount} leaked secrets), PR #${PR} ${gate} (/code-security)`,
    ],
  };
}
