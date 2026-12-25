# Code Security

Opsvorn's Code Security scans source code for vulnerabilities (SAST) and leaked credentials, imports
results from other scanners through SARIF, and gates CI builds and pull requests. Findings are then
ranked by what production actually runs. APM traffic shows which route handlers serve requests, so
a SQL injection in `GET /search` that gets thousands of requests a day ranks above a critical
finding in code nothing calls. The finding also shows who owns that service and who is on call for
it.

- **SAST.** 123 rules for JavaScript/TypeScript, Python, Go, Java and Ruby. The JavaScript and
  TypeScript taint rules run on the TypeScript compiler's AST. Every other rule runs on a lexer
  that understands comments and strings. Custom rules are written in YAML.
- **Secrets.** 74 detectors with keyword prefilters plus entropy, checksum or format validation. The
  scanner also searches git history. Raw secret values are never stored, logged, returned or sent
  in notifications.
- **SARIF 2.1.0** import from CodeQL, Semgrep, Trivy, gosec, Bandit, ESLint or any conformant tool,
  and export of everything Opsvorn knows.
- **A findings lifecycle** with states new, open, reopened, fixed and ignored. Each finding has
  stable fingerprints, triage, SLAs, a priority score and an audit trail.
- **A CI gate** with GitHub check-run annotations and a pull request comment, driven by
  **`opsvorn-scan`**, a single-file CLI with no dependencies.
- **Alerts** that page the owning on-call service or notify channels when a severe finding lands
  on a default branch.

| Where | What |
| --- | --- |
| `apps/server/src/security/code/` | Engines, rule packs, secret detectors, SARIF, lifecycle, gate, runtime context, alerting, scan queue and background loops |
| `apps/server/src/api/codesec.ts` | REST API under `/api/v1/code-security` |
| `apps/server/src/shared/codesec.ts` | Types shared with the web app (`@shared/codesec`): findings, scans, gate results, settings and defaults |
| `apps/web/src/pages/code-security/` | UI under `/code-security` |
| `tools/opsvorn-scan/opsvorn-scan.mjs` | The CLI (Node.js 18+, no dependencies), also served by the API |
| `apps/server/test/codesec-*.test.ts` | Tests: engine and fixtures, secrets, SARIF, API, gate and CLI |
| `apps/server/scripts/demo-codesec.ts` | Demo data: two repositories with three weeks of scans, triage and a failing pull request (also part of `pnpm demo`) |
| `apps/server/scripts/dev-codesec.ts` | Dev server with the demo data, live production traffic and a local webhook that prints every alert |

```mermaid
flowchart LR
  CLI[opsvorn-scan<br>tar.gz + git history] -->|POST /scans/tarball| Q[scan queue<br>scan.ts]
  SARIF[CodeQL / Semgrep / Trivy…<br>SARIF 2.1.0] -->|POST /sarif| Q
  Q --> A[analyze.ts<br>TS AST + token engines,<br>secret detectors]
  A -->|redacted, fingerprinted| L[lifecycle.ts]
  L --> F[(codesec_findings<br>events, scan_findings)]
  L --> G[gate.ts<br>check run, PR comment]
  G --> CLI
  SP[(spans: prod resources)] --> C[context.ts<br>route ↔ resource]
  C -->|reachable, req/day, owner| F
  F --> AL[alerting.ts]
  AL -->|page| P[createAlert → escalation → on-call]
  AL -->|notify| N[notification channels]
  F -->|new findings per commit| RG[release gates]
```

The files in `security/code/`:

| File | Does |
| --- | --- |
| `files.ts` | Intake: JSON file maps, tar / tar.gz uploads and local directories. Skips binaries, vendored folders and excluded globs |
| `text.ts` | A small lexer that blanks comments and string contents, so patterns don't match inside them by default, plus glob matching and entropy |
| `engine.ts` | The language-agnostic engines: regex pattern rules over masked source, and statement-level token taint |
| `ts-engine.ts` | The AST taint engine for the `js.*` taint rules, on the TypeScript compiler's parser (loaded lazily) |
| `packs/*.ts` | Rule packs: `javascript.ts`, `python.ts`, `go.ts`, `java.ts`, `ruby.ts`. `index.ts` registers them plus one pseudo-rule per secret detector |
| `rules.ts` | Rule registry, inline suppressions, autofix diffs and custom YAML rules |
| `secrets.ts` | Secret detectors, git history parsing, masking, keyed hashes and redaction |
| `routes.ts` | Route extraction (Express, Fastify, Next.js, Flask, Django, FastAPI, Go net/http and routers, gRPC, Rails, Sinatra) |
| `analyze.ts` | Runs a scan: picks the engine per file, applies suppressions, supersedes duplicates, redacts and fingerprints |
| `fingerprint.ts` | Stable fingerprints that survive code moving around the file |
| `sarif.ts` | SARIF import, export and a structural validator |
| `lifecycle.ts` | Merges a scan into its branch's findings and computes the new/fixed diff against the baseline |
| `scan.ts` | The scan queue (one scan at a time per server), stale-scan cleanup and retention |
| `gate.ts` | Gate evaluation, GitHub check-run payloads and pull request comments |
| `context.ts`, `scoring.ts` | Runtime context from APM; priority (0–100) and SLA deadlines |
| `store.ts` | Repositories, scans, findings, the overview and triage |
| `settings.ts` | Settings, per-rule overrides and custom rules |
| `alerting.ts` | Pages and notices for severe findings, and their resolution |
| `source.ts` | New findings per commit, for release gates |
| `runtime.ts` | The background loops |

## Getting started

1. **Create an API key** with the responder role (Profile → API keys). Keep it in your CI secret
   store.
2. **Download the CLI.** It's also linked from Code security → CLI & CI.

   ```sh
   export OPSVORN_URL=https://opsvorn.example.com
   export OPSVORN_API_KEY=…
   curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" \
     -o opsvorn-scan.mjs "$OPSVORN_URL/api/v1/code-security/cli/opsvorn-scan.mjs"
   ```

3. **Scan.** The CLI packs the files git would commit (tracked, plus untracked files that aren't
   ignored) into a tar.gz and uploads it. It waits for the scan, then prints the gate result and
   exits with the gate's status. Repository, branch, commit and pull request come from git and
   from GitHub Actions or GitLab CI variables when you don't pass them.

   ```sh
   node opsvorn-scan.mjs --repo acme/checkout
   ```

The repository appears under Code security → Repositories after its first scan. To light up
production reachability, map it to its services in **Runtime context** (see below).

## How code is analyzed

Each file goes through a lexer that blanks out comments and string contents while keeping line and
column positions. Patterns therefore don't match inside comments or string literals (a custom
`pattern-regex` rule can opt into strings), and inline suppressions can be read from the comments.

- **TypeScript AST engine** (JavaScript and TypeScript taint rules). This engine uses the TypeScript
  compiler's parser and follows data through scoped variables, destructuring, aliases of `req`,
  template literals, callbacks, and functions defined in the same file. Tagged templates such as
  `` sql`…` `` count as parameterized unless the tag is raw or unsafe. A source stops being
  tainted after an allow-list check, a validator or an early return. The compiler package is
  loaded lazily the first time a scan needs it.
- **Token engine** (everything else). This engine runs statement-level taint over the masked
  source. Python, Go, Java, Ruby and custom taint rules use it. If the TypeScript compiler can't
  be loaded, or `OPSVORN_CODESEC_NO_TS=1` is set, the `js.*` taint rules run here too. Those findings
  are marked **reduced fidelity** and the scan records which engine it used.
- **Pattern rules** are regular expressions over the masked source. A rule can require something
  elsewhere in the file (`fileHas`) or rule it out (`not`).

Every finding carries a redacted excerpt. Taint findings also carry their flow: source,
propagation steps and sink. Some pattern rules ship an **autofix** as a unified diff, for example
`rejectUnauthorized: false` → `true` or `new Buffer(` → `Buffer.from(`.

### Rule packs

| Pack | Rules | Sources understood |
| --- | --- | --- |
| JavaScript / TypeScript (`js.*`) | 46 (12 AST taint) | Express, Fastify, Koa, Hono, Next.js route handlers and API routes, Lambda events, browser `location` and `document` |
| Python (`py.*`) | 21 | Flask, Django, FastAPI, Tornado, AWS Lambda |
| Go (`go.*`) | 19 | net/http, gorilla/mux, chi, gin, echo, fiber |
| Java (`java.*`) | 19 | Servlet, Spring MVC, JAX-RS |
| Ruby (`rb.*`) | 18 | Rails, Sinatra, Rack |

The packs cover injection (SQL, NoSQL, OS command, code, template, LDAP, XPath), path traversal,
SSRF, open redirects, XSS, unsafe deserialization, XXE, prototype pollution, mass assignment,
regex injection, weak crypto and hashes, insecure randomness, disabled TLS verification, JWT
misuse, insecure cookies, CSRF exemptions, debug mode and hard-coded keys. Each rule has a CWE, an
OWASP Top 10 category, a precision rating, a fix and help text. The Rules page lists them all.
There you can disable a rule or change its severity (admin), and see how many open findings each
rule has on default branches.

### Custom rules

Admins add rules on the Rules page or through `POST /rules/custom` with a YAML document holding one
rule or a `rules:` list (up to 50). Patterns are JavaScript regular expressions; patterns that can
backtrack catastrophically, like `(a+)+`, are rejected. `POST /rules/validate` checks a document
without saving it. Custom rule ids get the `custom.` prefix.

```yaml
rules:
  - id: no-internal-admin-url
    name: Hard-coded internal admin URL
    message: Internal admin endpoints should come from configuration, not code.
    severity: medium            # critical, high, medium, low or info
    languages: [typescript, javascript]
    pattern-regex: https?://admin\.internal\.   # pattern-regex also matches inside strings
    pattern-not: \bexample\b
    paths:
      exclude: ["**/*.test.ts"]
    cwe: CWE-547
    fix: Read the URL from configuration.
  - id: shell-from-query
    name: Query parameter reaches a shell
    message: A query parameter reaches a shell command.
    severity: high
    languages: [python]
    taint:
      sources: ['request\.args\.get\(']
      sinks: ['os\.system\(', 'subprocess\.\w+\(.*shell=True']
      sanitizers: ['shlex\.quote\(']
    cwe: CWE-78
```

Keys: `id`, `message`, `severity` and `languages` (javascript, typescript, python, go, java, ruby or
generic) are required. A rule also needs one of `pattern`, `pattern-either` (a list),
`pattern-regex` or `taint`. `pattern` and `pattern-either` match code, with comments and string
contents blanked out (`view: bare`). `pattern-regex` also matches inside string literals
(`view: code`), which is what you want for URLs, hostnames and SQL text. Comments never match, and
setting `view` overrides the default. Optional keys are `name`, `pattern-not` (a string or a list,
tested against the line with its strings intact), `paths.include` / `paths.exclude` (globs), `view`,
`cwe`, `owasp`, `fix`, `help` and `metadata`.

### Suppressions

A comment on the finding's line, or on a comment-only line directly above it, suppresses it:

```ts
const html = marked(input); // opsvorn-ignore[js.xss]: sanitized by DOMPurify in render()

// opsvorn-ignore[js.ssrf, js.open-redirect]: URL comes from the allow-listed partner table
const res = await fetch(partner.url);
```

`opsvorn-ignore` with no list, or with `[*]`, suppresses every rule. A short id like `xss` matches
`js.xss`, and `js.*` matches a prefix. The markers of other tools, `nosemgrep`, `nosec` and
`NOSONAR`, are honored too and suppress every rule on their line. Suppressed findings are kept in
the **ignored** state with the reason "inline" and the comment's text, so an audit can still see
them. They never fail a gate.

Paths can be excluded globally in Settings (for example `fixtures/**`) or per run with the CLI's
`--exclude`. Vendored and generated folders such as `node_modules`, `vendor`, `dist` and `.git`
are always skipped.

## Secrets

74 detectors cover:

- cloud providers: AWS, Google Cloud and Firebase, Azure, DigitalOcean, Heroku, Cloudflare and
  Fastly;
- source hosts: GitHub, including fine-grained, app and refresh tokens, and GitLab;
- chat and webhooks: Slack, Discord, Microsoft Teams and Telegram;
- payments: Stripe, Square, Braintree and Shopify;
- package registries: npm, PyPI, RubyGems, NuGet and Docker Hub;
- AI providers: OpenAI, Anthropic and Hugging Face;
- messaging and observability: Twilio, SendGrid, Mailgun, Mailchimp, Datadog, New Relic, Sentry,
  Grafana and PagerDuty;
- developer tools: Linear, Atlassian, Postman and Databricks;
- secret managers: HashiCorp Vault, Terraform Cloud and Doppler;
- databases: PlanetScale and Supabase;
- private keys, age keys, JWTs, database URLs with passwords, credentials in URLs, and generic
  `secret=`/`password=` assignments that pass an entropy check.

Each detector has a keyword prefilter, so files that can't match are skipped cheaply. Where the
format allows, a hit is also validated with a checksum (GitHub's CRC32, npm), an entropy threshold
or an exact format. Placeholders such as `xxxx`, `changeme`, `your_api_key` and `${VAR}` are
discarded. Test-mode keys, such as Stripe's `sk_test_`, rank below live ones, and database URLs
that point at local hosts (`localhost`, `db`, `*.local`) are reported as **low**. The Rules page's
**Secret detectors** tab lists every detector (`GET /detectors`).

**History.** `opsvorn-scan --history N` adds the patches of the last N commits (default 200, at most
50 MB) to the upload. A history scan looks only for secrets. A secret that was deleted years ago
is still a live credential until someone rotates it. Its findings are labeled with the commit
where they were introduced, and they resolve only on later history scans.

**No raw secrets, ever.** Detection happens in memory during the scan. What's stored, returned,
exported, shown and sent in alerts is:

- a **masked preview**: a known prefix, `…`, then the last four characters for long values;
- a **keyed hash**: HMAC-SHA256 under the server secret `OPSVORN_SECRET`, truncated to 128 bits.
  Equal secrets correlate across files, branches and repositories without being stored, and
  without being guessable from the hash;
- **redacted excerpts**: every line shown, in SAST findings too, goes through the same detectors,
  and matches are replaced by their masked preview. Multi-line secrets such as private keys are
  masked line by line.

The Secrets tab groups findings by keyed hash. One leaked key committed in five places is one row
with five locations. **Mark revoked** closes every location at once, with the reason "revoked",
after you rotate the credential at the provider. An allowlist in Settings covers paths, regexes and
hashes that are known to be safe, such as documented example keys.

## SARIF

**Import.** Upload a SARIF 2.1.0 log in one of these ways:

- `opsvorn-scan --sarif results.sarif` (repeatable);
- the SARIF page;
- `POST /api/v1/code-security/sarif?repo=acme/checkout&commit=…&branch=…`.

The body can be the log itself, gzip of the log, or the `{ sarif, … }` wrapper used by GitHub's
code scanning upload API, where `sarif` is base64 of gzip; that format is accepted as is.
Repository metadata can be passed in the query string or in the wrapper. Each `run` becomes one
scan per tool (`run.tool.driver.name`), so CodeQL and Semgrep results for the same commit have
independent baselines and lifecycles. Uploads are validated structurally first. A broken log gets
a 400 response with up to 50 precise errors, such as `runs[0].results[3].locations[0]: …`.

Severity comes from, in order:

1. the tool's own severity property (Bandit `issue_severity`, `problem.severity`…);
2. `security-severity`: 9 or more is critical, 7 or more high, 4 or more medium, anything lower is
   low;
3. tags such as `high`;
4. the SARIF level: error is high, warning medium, note low.

Fingerprints are taken from `partialFingerprints` or `fingerprints` when present, or computed
otherwise. Message text and snippets pass through the secret redactor before they're stored.

**Export.** `GET /api/v1/code-security/sarif` takes the same filters as `GET /findings`: `repo` (the
repository's id), `branch`, `state`, `severity`, `rule`, `tool` and so on. It returns a valid SARIF 2.1.0 log with
one run per tool, Opsvorn's own findings plus everything imported. Each result carries its CWE tags,
`security-severity`, taint flows as `codeFlows`, and `partialFingerprints["opsvorn/v1"]`. Production
context goes in `properties`. Exports can be uploaded to GitHub code scanning or loaded into any
SARIF viewer. The export is valid against the same validator used for imports, and the tests check
the round trip.

## The findings lifecycle

A finding belongs to a repository and a branch, and its fingerprint is stable across scans. The
fingerprint hashes the rule, the path, the normalized code of the first line (or the secret's keyed
hash) and the occurrence index, so a finding keeps its identity when lines above it move. When a
scan completes, `lifecycle.ts` merges its results into the branch's findings in one transaction:

| State | Meaning |
| --- | --- |
| **new** | First reported by this scan. It moves to **open** on the next scan that still reports it |
| **open** | Still present |
| **fixed** | A later scan from the same tool on the same branch no longer reports it |
| **reopened** | Reported again after being fixed |
| **ignored** | Triaged away. The reason is one of false positive, accepted risk, used in tests, revoked or inline (a suppression). An ignore can carry an expiry date. When it passes, the hourly loop moves the finding back to open, or to fixed if the latest scan no longer reports it |

A pull request scan is compared with the latest scan of its base branch, so **new** in a pull
request means new compared with the target branch. The scan page shows the diff of new and fixed
findings.

**Triage.** Responders can assign a finding, override its severity, ignore it (with a reason,
comment and expiry) and comment on it. Bulk triage handles up to 200 findings per request. Every
change is written to the finding's timeline (`codesec_finding_events`) and to the audit log.

**SLAs.** Each severity has a fix deadline counted from first detection. The defaults are 7 days
for critical, 30 for high, 90 for medium, 180 for low, and none for info. Finding lists show the
time left and flag breaches, and the `slaBreached=true` filter finds them.

**Priority** (0–100) orders the findings list. The base score is critical 70, high 50, medium 30,
low 15 or info 5. Production context adds up to 30: +20 when the finding is inside a route handler
that served production traffic, up to +8 for request volume and +2 when the owning service has
someone on call. Code under tests loses 15. A reachable high therefore outranks an unreachable
critical.

## Runtime context from APM

`context.ts` connects a repository to the services built from it, then marks the findings whose
code serves production traffic. A repository is mapped to services in three ways:

1. **Span tags.** Services whose spans carry `git.repository_url`, `vcs.repository.url.full` or a
   similar tag naming the repository.
2. **Service definitions and the catalog.** Entities whose definition links the repository.
3. **By hand.** Set `services` on the repository page or through `PATCH /repos/:id`.

Each scan extracts the routes in the code and the line range of their handlers. Route sources
include `app.get('/search', …)`, `@app.route`, `@GetMapping`, `r.HandleFunc`, `get '/orders'` and
gRPC service methods. Every ten minutes the context loop reads the last 24 hours of APM resources
for the mapped services in production environments (Settings → `productionEnvs`, default `prod` and
`production`). It matches each resource, such as `GET /search` or
`payments.v1.PaymentService/Charge`, to its route. Route parameters (`:id`, `{id}`, `<id>`) and
concrete paths or `?` placeholders both match. A finding inside a matched handler becomes
**reachable**, with:

- the route;
- requests per day;
- the service;
- the owning team and who's on call.

Findings outside a matched handler still show the repository's services and their owner, but they
aren't reachable. The Findings list filters on `reachable=true`. The gate can be limited to
production-reachable code, and so can alerting, which is the default there.

## The CI gate

After every scan, the gate decides whether the build passes. The policy lives in Settings, and
each request can override it:

| Field | Default | Meaning |
| --- | --- | --- |
| `failOn` | `critical, high` | Severities that fail the build |
| `failOnSecrets` | `true` | Any secret fails the build, whatever its severity |
| `onlyNew` | `true` | Only findings new in this scan count (new against the PR's base branch, or the branch's previous scan). Old debt doesn't block unrelated changes |
| `productionOnly` | `false` | Only SAST findings in production-reachable code count. Secrets always count |

Suppressed and ignored findings never fail a gate, and triage after the scan counts: a finding
ignored since then no longer blocks. The result includes a summary and the violating findings with
their rule, severity and location. It also includes a GitHub **check-run payload**, with up to 50
annotations, and a **pull request comment** in markdown. The comment is a table of up to 25
findings, marks which ones block, and counts the findings the change fixed. Both are written by
the CLI (`--check-run FILE` and `--comment FILE`), so a later CI step can post them with your own
token. Opsvorn never needs write access to your git host.

The gate for a commit combines the latest scan of every tool, Opsvorn's own and imported SARIF. It's
available as `GET /gate?repo=acme/checkout&commit=<sha>&pr=482`, or as `POST /gate` with a
`policy` override. Release gates use the same data through `source.ts`.

## opsvorn-scan

```text
opsvorn-scan [path] [options]            upload source (tar.gz) and wait for the gate
opsvorn-scan --sarif results.sarif ...   import SARIF logs from other scanners
```

| Option | Meaning |
| --- | --- |
| `--url URL`, `--api-key KEY` | Opsvorn and an API key with the responder role. Prefer the `OPSVORN_URL` and `OPSVORN_API_KEY` env vars |
| `--repo owner/name`, `--branch`, `--commit`, `--pr N`, `--base-branch`, `--base-commit`, `--pr-title`, `--default-branch` | Repository metadata, detected from git and CI variables when omitted |
| `--history [N]` | Also scan the last N commits for secrets (default 200) |
| `--exclude GLOB` | Skip paths (repeatable) |
| `--no-secrets`, `--no-sast` | Skip a scanner |
| `--max-file-kb N` | Largest file uploaded (default 1000) |
| `--sarif FILE` | Upload SARIF instead of source (repeatable) |
| `--dry-run` | List what would be uploaded and exit |
| `--fail-on LIST`, `--[no-]fail-on-secrets`, `--production-only`, `--all-findings` | Override the gate policy for this run |
| `--no-fail` | Report only: exit 0 even when the gate fails |
| `--no-wait`, `--timeout SECONDS` | Don't wait for results, or wait at most this long (default 600) |
| `--format text\|json\|markdown\|github` | Output. `github` is the default on GitHub Actions and emits annotations plus a job summary |
| `--check-run FILE`, `--comment FILE` | Write the check-run payload or the PR comment |
| `--quiet` | Only print the gate result |

| Exit code | Meaning |
| --- | --- |
| 0 | The gate passed, or `--no-fail` was set |
| 1 | The gate failed: new findings at a failing severity, or a new secret |
| 2 | Usage error, such as an unknown flag or a missing URL or API key |
| 3 | The upload failed or the server returned an error |

The CLI uploads what git would commit: tracked files plus untracked files that aren't ignored.
Outside a git repository it walks the directory and skips vendored and build folders such as
`node_modules`, `vendor` and `dist`. It skips binaries and files over `--max-file-kb`, and it never
sends the `.git` directory. `--dry-run` shows exactly what would leave the machine.

### GitHub Actions

```yaml
# .github/workflows/opsvorn-code-security.yml
name: Code security
on:
  push:
    branches: [main]
  pull_request:

jobs:
  opsvorn-scan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # full history for the secrets scan and the PR baseline
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Scan and gate
        env:
          OPSVORN_URL: https://opsvorn.example.com
          OPSVORN_API_KEY: ${{ secrets.OPSVORN_API_KEY }}
        run: |
          curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" \
            -o opsvorn-scan.mjs "$OPSVORN_URL/api/v1/code-security/cli/opsvorn-scan.mjs"
          node opsvorn-scan.mjs --history 200 --comment opsvorn-comment.md
```

### GitLab CI

```yaml
# .gitlab-ci.yml
opsvorn-scan:
  stage: test
  image: node:20
  variables:
    GIT_DEPTH: 0                  # full history for the secrets scan and the MR baseline
    OPSVORN_URL: https://opsvorn.example.com
    # OPSVORN_API_KEY: set as a masked CI/CD variable
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  script:
    - >
      curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY"
      -o opsvorn-scan.mjs "$OPSVORN_URL/api/v1/code-security/cli/opsvorn-scan.mjs"
    - node opsvorn-scan.mjs --history 200 --format markdown --comment opsvorn-comment.md
  artifacts:
    when: always
    paths: [opsvorn-comment.md]
```

The `- >` folded block matters. An unquoted `Authorization: Bearer …` would be parsed as a YAML
mapping.

### Other CI systems

```sh
export OPSVORN_URL=https://opsvorn.example.com
export OPSVORN_API_KEY=…   # from your secret store
curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -o opsvorn-scan.mjs "$OPSVORN_URL/api/v1/code-security/cli/opsvorn-scan.mjs"
node opsvorn-scan.mjs \
  --repo acme/checkout --branch "$BRANCH" --commit "$COMMIT_SHA" \
  --pr "$PR_NUMBER" --base-branch main
```

To combine another scanner with the gate, upload its SARIF without waiting, then scan. The second
run gates the whole commit, so its result covers every tool:

```sh
semgrep scan --sarif -o semgrep.sarif
node opsvorn-scan.mjs --sarif semgrep.sarif --no-wait
node opsvorn-scan.mjs
```

## Alerting

Settings → Alerting turns on alerts for severe findings on default branches. Pull request and
feature branch findings belong to the gate, not to on-call.

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | off | Alerting on or off |
| `mode` | `notify` | `page` raises an alert on `serviceId` through the on-call engine, with escalation, acknowledgement and contact methods. `notify` sends to `channelIds` |
| `minSeverity` | `critical` | Lowest severity that alerts |
| `productionOnly` | `true` | Only findings that are reachable in production alert |

The loop runs right after each context refresh and handles up to 50 findings per run. The dedup
key is `codesec:<repositoryId>:<fingerprint>`, so a finding alerts once, however many scans report
it. In `notify` mode a run sends one message per finding for up to three findings, then a single
digest. The alert resolves when the finding is fixed or ignored, or when its repository is
removed. Messages include the rule, the repository, branch and location, CWEs, production traffic
and route, the redacted code line, the suggested fix and a link to the finding. A secret appears
only as its detector, masked preview and length.

## Settings

Admins edit these on the Settings page or with `PUT /settings` (partial updates):

| Setting | What |
| --- | --- |
| `gate` | The gate policy above |
| `sla` | Days to fix per severity (0 disables) |
| `alert` | Alerting above |
| `allowlist` | Secret allowlist: `paths` (globs), `patterns` (regexes on the value) and `hashes` (keyed hashes) |
| `excludes` | Globs that are never scanned |
| `productionEnvs` | Environments that count as production for runtime context |

Per-rule enable/disable and severity overrides use `PATCH /rules/:id`.

## API

Everything is under `/api/v1/code-security`. Endpoints accept session cookies or
`Authorization: Bearer <api key>`. Uploads check credentials before the body is read.

| Method and path | Role | What |
| --- | --- | --- |
| `GET /overview` | viewer | Open findings by severity and state, reachable and secret counts, SLA breaches, a 30-day trend, top CWEs, languages, repositories, top findings, recent scans and the engine in use |
| `GET /repos`, `GET /repos/:id` | viewer | Repositories, with branches, pull requests, scans and mapped services |
| `PATCH /repos/:id` | responder | `services`, `defaultBranch`, `team`, `url` |
| `DELETE /repos/:id` | admin | Delete a repository and its findings (resolves its alerts) |
| `POST /repos/:id/context` | responder | Refresh runtime context now |
| `GET /scans`, `GET /scans/:id`, `GET /scans/:id/gate` | viewer | Scans and their gates |
| `POST /scans` | responder | JSON upload: `{ repo, branch, commit, pr, files: { path: content } }` |
| `POST /scans/tarball` | responder | tar or tar.gz upload, metadata in the query string (used by the CLI) |
| `POST /scans/local` | admin | Scan a server directory below `OPSVORN_CODESEC_LOCAL_ROOTS` |
| `POST /sarif`, `GET /sarif` | responder, viewer | SARIF import and export |
| `GET /gate`, `POST /gate` | viewer | Gate for a commit (all tools), with an optional `policy` override |
| `GET /findings`, `GET /findings/:id` | viewer | Filters: `repo` (id), `branch` (`all`), `state` (`active`, `all` or a list), `severity`, `kind`, `rule`, `tool`, `cwe`, `language`, `reachable`, `assignee`, `q`, `path`, `slaBreached`, `onlyNew`, `scan`, `secret`, `sort`, `limit`, `offset` |
| `PATCH /findings/:id`, `PATCH /findings` | responder | Triage: `ignore`, `assigneeId`, `severity`; bulk takes `ids` (≤200) |
| `POST /findings/:id/comments` | responder | Comment |
| `GET /rules`, `PATCH /rules/:id` | viewer, admin | Rules with open counts, and per-rule overrides |
| `POST /rules/validate` | responder | Check custom rule YAML |
| `POST /rules/custom`, `PUT /rules/custom/:id`, `DELETE /rules/custom/:id` | admin | Custom rules |
| `GET /secrets`, `GET /detectors` | viewer | Secrets grouped by keyed hash, and the detector list |
| `GET /settings`, `PUT /settings` | viewer, admin | Settings |
| `GET /cli/opsvorn-scan.mjs` | viewer | The CLI |

Uploads return `202` with the queued scans, or `200` with the gate when `wait=true` and the scan
completes.

## Operations

| Loop | Every | Does |
| --- | --- | --- |
| `codesec-scans` | continuous | Analyzes queued scans one at a time, in process. A scan still queued when the server stops is marked failed ("Interrupted"), so rerun that CI job |
| `codesec-context` | 10 min (first after 45 s) | Refreshes runtime context, then runs finding alerts |
| `codesec-ignore-expiry` | 1 h | Ends expired ignores: the finding goes back to open, or to fixed if the latest scan no longer reports it |
| `codesec-stale-scans` | 5 min | Fails scans queued for over 1 h or running for over 15 min |
| `codesec-retention` | 24 h | Deletes scans older than 180 days, but always keeps each branch's and tool's latest baseline |

| Limit | Value |
| --- | --- |
| Upload body (JSON or tarball) | 24 MB |
| SARIF after decompression | 64 MB |
| Largest file analyzed | 1 MB |
| Source per scan | 10,000 files, 40 MB |
| Decompressed tarball | 120 MB |
| Git history patch | 50 MB |

| Environment variable | What |
| --- | --- |
| `OPSVORN_SECRET` | Also keys the secret hashes. Changing it changes every hash, so existing findings won't correlate with new ones |
| `OPSVORN_CODESEC_NO_TS=1` | Never load the TypeScript compiler (token engine only) |
| `OPSVORN_CODESEC_LOCAL_ROOTS` | Directories admins may scan in place, separated like `PATH`. Unset disables `POST /scans/local` |
| `OPSVORN_SCAN_CLI` | Path of `opsvorn-scan.mjs` to serve, when the image doesn't keep `tools/opsvorn-scan` |

## Demo and development

```sh
cd apps/server
PORT=4049 pnpm exec tsx scripts/dev-codesec.ts
```

This starts Opsvorn in memory with the demo. Sign in as `dev@example.com` / `opsvorn-dev-pass`. The demo
has two repositories:

- `acme/checkout`, a TypeScript storefront mapped to `web-frontend`;
- `acme/payments`, a Go service.

Both come with three weeks of scans, a Semgrep SARIF import and triage history. Pull request #482
fails its gate on a new path traversal. Synthetic production spans make the SQL injection in
`GET /search` reachable. About 45 seconds after start, the alert loop posts one notice to a local
webhook, which prints it. All the secrets in the demo are generated at run time and exist only as
masked previews and keyed hashes.
