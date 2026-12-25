# Plugins

Plugins extend Opsvorn without forking it. A plugin is a folder, or a signed `.vgp` package, with a
`opsvorn-plugin.json` manifest and usually one JavaScript file. A plugin can add:

- **check types** for monitors;
- **notifiers** that become channel types;
- **data sources** for dashboards and the plugin page;
- **UI panels** rendered in sandboxed frames;
- **workflow actions**;
- **integration packs**.

Plugin code runs in an isolated **sandbox**: a worker thread with its own heap limit, running a `vm`
realm without Node globals. It reaches the outside world only through a small host API, and every
capability is checked against the **permissions** an admin approved at install.

Admins install plugins from a file, a URL, a registry (the marketplace) or a developer folder. They
review exactly what each plugin can do before it runs, and can disable, reconfigure, roll back or
uninstall it at any time. Every change is audited.

| Piece | Where |
| --- | --- |
| Manifest schema, validation rules, permission texts | `apps/server/src/plugins/manifest.ts` |
| JSON-schema subset (settings, check configs, queries, inputs) and form fields | `plugins/jsonschema.ts` |
| `.vgp` packages, content digest, ed25519 signatures, tar | `plugins/package.ts`, `plugins/tar.ts` |
| Sandbox: worker host, worker source, in-realm prelude (the plugin API) | `plugins/sandbox/{host,worker-source,prelude}.ts` |
| Host API: guarded fetch, key-value storage, secrets, metrics, crypto | `plugins/host-api.ts` |
| Plugin manager: review, install, upgrade, rollback, uninstall, settings, lifecycle, panels | `plugins/manager.ts` |
| Process hub (checks and notifiers are looked up without a `Ctx`) | `plugins/hub.ts` |
| Seams: the `plugin` monitor type, channel types, workflow actions, data sources and dashboard widgets, packs | `plugins/{checks,notifiers,actions,datasources,packs}.ts` |
| Shaping check results and data source results | `plugins/results.ts` |
| Registries, the built-in sample registry, semver | `plugins/{registry,sample-registry,semver}.ts` |
| Admin settings (trusted keys, private hosts, registries), sealed secrets | `plugins/store.ts` |
| Logs and usage counters | `plugins/activity.ts` |
| Background loops (reconcile, prune, auto-update) | `plugins/runtime.ts` |
| Panel bridge (`window.opsvorn` in frames) and the panel and icon CSPs | `plugins/panel-bridge.ts` |
| HTTP API (`/api/v1/plugins/*`) and panel files (`/plugins/:id/ui/:token/*`) | `apps/server/src/api/plugins.ts` |
| Tables `plugins`, `plugin_versions`, `plugin_kv`, `plugin_logs`, `plugin_usage` | `apps/server/src/db/schema.ts` |
| Web UI (`/plugins`, `/plugins/marketplace`, `/plugins/developer`, `/plugins/settings`, `/plugins/:id/:tab`) | `apps/web/src/pages/plugins/` |
| CLI, templates and SDK typings | `tools/create-opsvorn-plugin/` |
| Example plugins | `examples/plugins/` (older versions in `examples/plugins/_archive/`) |
| Tests | `apps/server/test/plugins-{sandbox,package,api,contrib}.test.ts` |
| Dev data | `apps/server/scripts/dev-plugins.ts`, `apps/server/scripts/demo-plugins.ts` |

## Concepts

- **Plugin id.** Ids have the form `publisher.name`, for example `acme.inventory`. They use
  lowercase letters, digits, `-` and `.`, are at most 40 characters, and contain at least one dot.
  One version of a plugin is active at a time. The last 5 versions stay stored for rollback.
- **Contributions.** These are what a plugin adds, declared under `contributes` in the manifest and
  implemented in code. Each item has a short id (`[a-z0-9][a-z0-9_-]*`, at most 32 characters) that
  is unique within the plugin.
- **Permissions.** A plugin declares everything it needs from the host: network hosts, named
  secrets, its own storage, and writing metrics. Admins approve them at install. Upgrades that ask
  for more must be approved again.
- **Settings.** Plugin-wide configuration that admins fill in on the plugin's Settings tab. They
  are described by a JSON schema in the manifest.
- **Sandbox.** One worker per plugin. It starts lazily on the first call, stops after 15 minutes
  idle, and restarts with backoff after a crash.
- **Registry.** A `registry.json` file listing plugins with the download URL and sha256 of each
  version. The marketplace shows the registries configured in Plugins › Settings. A built-in
  registry, "Opsvorn examples", serves the plugins in `examples/plugins`.

## Quick start

Below, `opsvorn-plugin` is the plugin command-line tool. Download it from your Opsvorn address; it has
no dependencies and needs Node.js 20 or later.

```bash
mkdir -p ~/opsvorn-plugin-tools && curl -fsSL https://opsvorn.example.com/install/plugin-tools.tgz | tar -xz -C ~/opsvorn-plugin-tools
alias opsvorn-plugin="node ~/opsvorn-plugin-tools/opsvorn-plugin.mjs"

mkdir -p ~/opsvorn-plugins && cd ~/opsvorn-plugins

# 1. Scaffold. Templates: check, notifier, datasource, action, panel.
opsvorn-plugin init http-text --id acme.http-text --kind check

# 2. Validate the manifest, the files and the code (it compiles the entry like the sandbox does).
opsvorn-plugin validate http-text

# 3. Sign and pack it.
opsvorn-plugin keygen --out publisher                 # publisher.pem (keep it secret) and publisher.pub
opsvorn-plugin pack http-text --key publisher.pem     # http-text/acme.http-text-0.1.0.vgp

# 4. Install it with an admin API key. --trust-key trusts your publisher key the first time.
export OPSVORN_URL=https://opsvorn.example.com OPSVORN_API_KEY=vgl_…
opsvorn-plugin install http-text/acme.http-text-0.1.0.vgp --trust-key
```

Monitors › New now offers the **HTTP text match** check type, and you can test-run it from the
plugin's **Check types** tab. After a change, pack and install again: installing the same version
replaces the plugin.

If you run Opsvorn from its source code, developer mode skips packing and signing: start the server
with `OPSVORN_PLUGINS_DEV_DIR=~/opsvorn-plugins pnpm dev`, open Plugins › Developer and click **Load**
next to the plugin. Loading again after an edit reloads it immediately.

To try the whole platform with demo data, run
`pnpm --filter @opsvorn/server exec tsx scripts/dev-plugins.ts`. It starts an in-memory Opsvorn on
port 4058 (`PORT` overrides it) and installs four example plugins from the sample registry, with
monitors, a channel, a data source and panels. Developer mode points at `examples/plugins`. Sign in
as `dev@example.com` / `opsvorn-dev-pass`.

## The manifest

`opsvorn-plugin.json` sits at the root of the plugin folder or package:

```json
{
  "id": "acme.inventory",
  "name": "Inventory",
  "version": "1.2.0",
  "description": "Checks and charts the Acme inventory service.",
  "author": { "name": "Acme SRE", "email": "sre@acme.example" },
  "license": "MIT",
  "homepage": "https://acme.example/opsvorn",
  "icon": "icon.svg",
  "categories": ["Checks", "Dashboards"],
  "keywords": ["inventory"],
  "opsvorn": ">=0.1.0",
  "entry": "index.js",
  "permissions": {
    "network": ["inventory.acme.example", "*.cdn.acme.example"],
    "secrets": [{ "name": "INVENTORY_TOKEN", "description": "Read-only API token" }],
    "storage": true,
    "metrics": true
  },
  "settings": {
    "type": "object",
    "properties": {
      "region": { "type": "string", "title": "Region", "enum": ["eu", "us"], "default": "eu" }
    }
  },
  "contributes": {
    "checks": [
      {
        "id": "stock",
        "name": "Stock level",
        "description": "Fails when an item's stock falls below a threshold.",
        "timeoutMs": 15000,
        "config": {
          "type": "object",
          "properties": {
            "sku": { "type": "string", "title": "SKU" },
            "min": { "type": "integer", "title": "Minimum stock", "default": 10, "minimum": 0 }
          },
          "required": ["sku"]
        }
      }
    ]
  }
}
```

| Field | Rules |
| --- | --- |
| `id` | `publisher.name`, lowercase, at most 40 characters, at least one dot. |
| `name`, `description` | Display name (at most 100 characters) and description (at most 500). |
| `version` | Semver (`1.2.0`, `2.0.0-beta.1`). Prereleases are never auto-installed. |
| `author` | A string, or `{ name, email?, url? }`. |
| `homepage`, `repository`, `license` | Optional strings. |
| `icon` | A relative path to an `.svg` or `.png` file in the package, at most 64 KB. It is served with a script-free CSP. |
| `categories`, `keywords` | At most 5 categories and 20 keywords, for marketplace search. |
| `opsvorn` | The range of Opsvorn versions the plugin works with (default `*`). Incompatible versions cannot be installed. |
| `entry` | The `.js` or `.cjs` file with the plugin's code (default `index.js`). It is required when the plugin contributes checks, notifiers, data sources or actions. Panel-only and pack-only plugins ship no code. |
| `permissions` | See [Permissions](#permissions). |
| `settings` | An object schema for plugin-wide settings. |
| `contributes` | At least one contribution. See [Contributions](#contributions). |

### Schemas

`settings`, check `config`, notifier `config`, data source `query` and action `input` all use the
same JSON-schema subset. Opsvorn validates and coerces values against it, fills in defaults, and
renders it as a form:

- **The object:** `type: "object"`, `title`, `description`, `properties` (at most 50) and
  `required`.
- **Properties:**
  - `type`: `string`, `number`, `integer`, `boolean`, `array` (of strings or numbers, through
    `items`) or `object`;
  - labels and hints: `title`, `description` and `examples`;
  - values: `default` and `enum`;
  - string limits: `minLength`, `maxLength` and `pattern`;
  - number limits: `minimum` and `maximum`;
  - `format`: `url`, `uri`, `email`, `hostname`, `password`, `textarea`, `code`, `json` or
    `duration`;
  - `writeOnly`.
- **Field order:** forms show fields in the order the manifest lists them. Opsvorn records that order
  in `order` when it parses the manifest, because the database reorders JSON keys.
- **Secret fields:** a property with `format: "password"` or `writeOnly: true` is a secret. It is
  stored encrypted, masked in API responses, and kept when a form sends the mask back. Secret
  fields are allowed in `settings` and notifier `config` only:
  - check configs live on monitors;
  - data source queries live on dashboards;
  - action inputs live in workflows.

  Those places are plain JSON, so for credentials there, declare a secret in
  `permissions.secrets` and read it with `ctx.secrets.get()`.
- **Reserved keys:** check configs cannot use the keys `pluginId` or `checkType`.

## Permissions

| Permission | Grants | The review shows |
| --- | --- | --- |
| `network: ["api.example.com", "*.example.com", "host:8443", "*"]` (at most 50) | `ctx.fetch` to those hosts. `*.example.com` matches subdomains. A port pins the port. `*` allows any public host, and the review warns about it. | "Can make HTTP requests to api.example.com" |
| `secrets: ["API_TOKEN", { "name": "…", "description": "…" }]` (UPPER_SNAKE, at most 20) | `ctx.secrets.get(name)` for those names. Admins set the values on the Settings tab. They are stored encrypted and never returned by the API. | "Can read secret API_TOKEN" |
| `storage: true` | `ctx.kv`, the plugin's own key-value store. | "Can store data in its own key-value storage" |
| `metrics: true` | `ctx.metrics.write`. Samples go to Opsvorn's metrics store tagged `plugin:<id>`. | "Can write metrics (tagged plugin:<id>)" |

These need no permission: logging, settings, `crypto`, timers, `URL` and the plugin's own
contributions.

**Private networks.** Even with `*`, plugins reach public addresses only. Loopback, private,
link-local and metadata addresses are refused. The check happens again at connect time, after DNS
and redirects. An admin can allow specific internal hosts in Plugins › Settings › Allowed private
hosts.

**Review and approval.** Installing is two steps:

1. `POST /plugins/review` reads the package and returns a single-use token, valid for 10 minutes.
   The review contains:
   - the manifest and the permission lines;
   - the signature status;
   - warnings and blockers;
   - for an upgrade, the version change (`patch`, `minor`, `major` or `downgrade`) and the
     permissions it adds.
2. `POST /plugins/install` with the token and the approved permissions installs the plugin.

The approved permissions must cover what the package asks for. An upgrade or rollback that asks for
more must be approved again. Auto-updates never install such versions: they wait for an admin. The
sandbox enforces the approved permissions, not the requested ones.

## Writing plugin code

The entry is a CommonJS script. `require` resolves only the SDK (`@opsvorn/plugin-sdk`, or the aliases
`@opsvorn/sdk` and `opsvorn`). Bundle any other dependencies into the entry file, for example with
esbuild.

```js
'use strict';
const { definePlugin } = require('@opsvorn/plugin-sdk');

module.exports = definePlugin({
  // Optional. Runs once when the sandbox starts. A rejection marks the plugin as failed.
  async activate(ctx) {
    ctx.log.info('started', { region: ctx.settings.region });
  },
  checks: {
    // A function, or an object with check() or run().
    stock: async (config, ctx) => {
      const token = await ctx.secrets.get('INVENTORY_TOKEN');
      const res = await ctx.fetch(`https://inventory.acme.example/items/${encodeURIComponent(config.sku)}`, {
        headers: { authorization: `Bearer ${token}` },
        timeoutMs: ctx.timeoutMs - 500,
      });
      if (!res.ok) return { status: 'down', message: `Inventory API answered ${res.status}` };
      const item = await res.json();
      await ctx.metrics.write('inventory.stock', item.stock, { sku: config.sku });
      return {
        status: item.stock >= config.min ? 'up' : 'down',
        message: `${item.stock} in stock (minimum ${config.min})`,
        latencyMs: res.durationMs,
        metrics: { Stock: item.stock, Warehouse: item.warehouse },
      };
    },
  },
});
```

`module.exports = { … }` and `exports.default = { … }` work too, because `definePlugin` only helps
editors with types. The template ships `opsvorn-plugin.d.ts` and a `jsconfig.json`, so VS Code
type-checks plain JavaScript against the plugin API.

### The plugin API

Every handler gets `ctx`. The same API, without the per-call fields, is also available as the
global `opsvorn`.

| Member | What it does |
| --- | --- |
| `ctx.settings` | The plugin's settings, with defaults applied and secret fields included. Deep-frozen. |
| `ctx.plugin` | `{ id, version }`. |
| `ctx.timeoutMs` | How long this call may run. Leave some of it for your own timeouts. |
| `ctx.run` | For actions that run inside a workflow: `{ id, number, workflowId, workflowName, url, triggerKind, step, attempt }`. `null` otherwise. |
| `ctx.log.debug/info/warn/error(message, attrs?)` | Writes to the plugin's log, which admins see on the Logs tab. `console.*` writes there too. |
| `ctx.fetch(url, init?)`, `ctx.http.fetch` | An HTTP request to an approved host. See below. |
| `ctx.kv.get(key)`, `.set(key, value, { ttlSeconds }?)`, `.delete(key)`, `.list(prefix?, { limit }?)` | Key-value storage, shared by all server instances. Values are JSON. Needs `storage`. |
| `ctx.secrets.get(name)` | A declared secret, or `null` when it is unset. |
| `ctx.metrics.write(name, value, tags?)` or `.write([{ name, value, tags?, kind?, timestamp? }])` | Metric samples. `kind` is `gauge` (the default), `count`, `rate` or `distribution`. Needs `metrics`. |
| `ctx.crypto` | Synchronous helpers that return hex strings unless you pass an encoding: `sha256`, `hash(alg, …)`, `hmacSha256`, `hmac(alg, …)`, `randomUUID`, `randomHex(bytes)`, `base64Encode(text, 'base64' \| 'base64url')`, `base64Decode` and `timingSafeEqual`. |

**`fetch`.** The init options are:

- `method` and `headers`;
- `body`: a string, a JSON value (sent as JSON), or `URLSearchParams` (sent form-encoded);
- `timeoutMs`: default 10 s, at most 30 s;
- `redirect: 'manual'`;
- `responseType: 'base64'` for binary bodies.

The response has `status`, `statusText`, `ok`, `url`, `redirected`, `headers` (with `get`, `has`,
`forEach`, `keys` and `entries`), `body` (the text), `durationMs`, `text()` and `json()`. Bodies
are limited to 1 MB going out and 5 MB coming in, with at most 5 redirects. Each redirect hop is
checked against the permissions again. Failures reject with an `Error` whose `code` is set:
`EPERM` (the host is not in the network permission), `EPRIVATEADDR`, `EINVAL`, `ETIMEDOUT`,
`ETOOBIG`, `EREDIRECT`, or the network error's own code (for example `ECONNREFUSED`).

**Globals.** `console`, `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval`,
`queueMicrotask`, `URL`, `URLSearchParams`, `atob` and `btoa` are available, along with the
standard JavaScript built-ins. The following are not:

- `process`, `Buffer`, `require` for Node modules, `import()`;
- the filesystem, sockets and child processes;
- `eval` and `new Function`;
- WebAssembly, `SharedArrayBuffer`, `Atomics` and typed arrays.

Only strings cross between the sandbox and the host.

**Limits.**

- **Sandbox:** 64 MB heap per plugin and 64 calls in flight.
- **Storage:** 1000 keys of at most 64 KB each. TTLs are at most 366 days.
- **Metrics:** 500 samples and 20 tags per write.
- **Call timeouts:** checks use their `timeoutMs` (default 30 s); notifiers and data sources get
  30 s; actions get the workflow step's timeout, at most 5 minutes.
- **Recovery:** a call that overruns its timeout is cut off. If the plugin keeps the worker busy,
  the worker is killed and restarts on the next call. A plugin that crashes restarts with
  exponential backoff (1 s up to 60 s).

## Contributions

### Check types

```json
"checks": [{ "id": "stock", "name": "Stock level", "description": "…", "timeoutMs": 15000, "config": { "type": "object", "properties": { … } } }]
```

Each check type appears in the monitor form, under **Plugins**, as a monitor of type `plugin`. The
monitor's config is `{ pluginId, checkType, …the check's own config }`, validated against the
check's schema. The scheduler runs it like any other check: alerts, paging, status pages, SLOs and
maintenance windows all apply.

`check(config, ctx)` returns `{ status, message?, latencyMs?, metrics? }`:

- **`status`:**
  - `up` (also `ok`, `pass`, `passed`, `success`, `healthy` or `true`) is up;
  - `degraded` (also `warn` or `warning`) is up, with the message prefixed "Degraded:";
  - anything else is down.
- **`latencyMs`:** defaults to the call's duration.
- **`metrics`:** `{ label: value }` or `[{ label, value, unit? }]`. At most 30 entries are shown as
  facts on the monitor's run.

A thrown error or a timeout makes the run **down**, with the error as the message. The run's
timeout is the lower of the monitor's timeout and the check type's `timeoutMs`. Admins can test a
check type with any config from the plugin's **Check types** tab
(`POST /plugins/:id/checks/:item/test`).

### Notifiers

```json
"notifiers": [{ "id": "matrix", "name": "Matrix", "description": "…", "category": "Chat", "config": { … } }]
```

Each notifier becomes the channel type `plugin:<pluginId>:<notifierId>`. The plugin id and the
notifier id together are at most 42 characters. The type shows up in Channels › New under its
`category` (default "Plugins"), with a form built from `config`. Secret fields are stored and
masked like the built-in channels' secrets. Test sends, alert and incident paging, escalations and
monitor notifications all deliver through the notifier.

`send(config, message, ctx)` gets the message Opsvorn sends to every channel:

```ts
{
  kind: 'alert' | 'alert_bundle' | 'alert_status' | 'monitor_status' | 'incident' | 'notice' | 'test';
  state: string;
  severity: string;
  title: string;
  text: string;
  shortText: string;
  url: string;
  ackUrl?: string;
  resolveUrl?: string;
  fields: Array<{ name: string; value: string }>;
  alertId?: number;
  alertIds?: number[];
  dedupKey?: string;
  monitorId?: string;
  data?: Record<string, unknown>;
}
```

A thrown error is a failed delivery, retried by the dispatcher like any channel. When the plugin is
disabled or uninstalled, the channel type disappears. Channels that use it then fail with "Plugin …
is not installed or is disabled" until it returns.

### Data sources

```json
"datasources": [{ "id": "requests", "name": "Requests", "description": "…", "returns": "series", "query": { … } }]
```

`query(request, ctx)` gets the following request:

```ts
{
  query: { … };  // validated against the data source's query schema
  range: { from: string; to: string; fromMs: number; toMs: number };
  maxDataPoints: number;
  intervalMs: number;
}
```

It returns one of these shapes:

- **Series:** `{ series: [{ name, tags?, points: [[time, value], …] }] }`. A point can also be
  `{ t, v }`. Times are epoch milliseconds or seconds, or ISO strings.
- **Table:** `{ columns?: [name | { name, type }], rows: [[…] | { … }] }`. Column types are
  `string`, `number`, `boolean` and `time`. They are inferred when not given.
- **Rows:** a bare array of row objects.

`returns: "table"` turns series into `series, time, value` rows. Results are capped at 50 series,
5000 points per series, 5000 rows and 50 columns.

Data sources are used in four places:

- the plugin's **Data sources** tab, an explorer with a query form, a time range and a chart or
  table. It links as `/plugins/:id/data?ds=&query=&t=`.
- dashboards, through the widget type `plugin_datasource`
  (`options: { pluginId, datasourceId, query, maxDataPoints? }`). String query values can use
  dashboard variables (`$service`).
- the plugin's own panels, through `opsvorn.query()`.
- other features, through the `pluginDataSources` registry in `plugins/datasources.ts`, which
  provides `list`, `query` and `subscribe`. Keys look like `<pluginId>/<datasourceId>`.

The REST equivalent is `POST /plugins/:id/datasources/:item/query { query, from, to, maxDataPoints }`.

### UI panels

```json
"panels": [{ "id": "timeline", "title": "Release timeline", "path": "ui/timeline.html", "height": 360, "placement": ["plugin", "dashboard"] }]
```

A panel is an HTML page in the package's `ui/` folder, with its scripts, styles and images next to
it. Placement:

- `plugin` shows it on the plugin's **Panels** tab;
- `dashboard` makes it available as the dashboard widget `plugin_panel`
  (`options: { pluginId, panelId }`).

In **Dashboards → Edit → Add widget**, choose **Plugin data** for a data source or **Plugin panel** for an interactive panel. Each viewer needs access to that plugin. Dashboard settings are not secret storage: keep credentials in plugin settings, not the query. Panels and plugin data widgets are excluded from share links, snapshots and reports.

Each frame is isolated in three ways:

- **The frame:** `<iframe sandbox="allow-scripts">` with an opaque origin, so it has no cookies and
  no access to the Opsvorn page.
- **The CSP:** scripts and styles come from the package only (inline styles are fine, inline
  scripts are not), and the CSP sets `connect-src 'none'`.
- **The URL:** the files are served from a signed URL that expires
  (`/plugins/:id/ui/:token/<path>`).

The only way out of the frame is the bridge. Opsvorn injects it as `window.opsvorn`:

```js
const ctx = await opsvorn.context();  // { pluginId, panelId, placement, range: { from, to }, user: { name }, settings }
const data = await opsvorn.query('releases', { service: 'checkout' }, ctx.range);  // this plugin's data sources only
opsvorn.on('context', (c) => redraw(c.range));  // the time range changed
opsvorn.on('theme', (t) => {});  // { mode: 'dark' | 'light', vars }; the CSS variables are applied for you
await opsvorn.open('https://example.com/runbook');  // opens http(s) links in a new tab
opsvorn.resize(480);  // optional: the frame follows the document height on its own
```

`settings` in the context are the plugin's non-secret settings.

### Workflow actions

```json
"actions": [{ "id": "publish", "name": "Publish release", "description": "…", "input": { … }, "output": ["id", "url"], "dangerous": false }]
```

Each action becomes the workflow step type `plugin.<pluginId>.<actionId>`, listed in the workflow
builder under the plugin's name:

- `input` drives the step form, and step inputs can use `{{ }}` expressions;
- `output` lists the keys the data picker offers to later steps (`steps.<id>.output.<key>`);
- `dangerous: true` makes the builder suggest an approval step before it.

`run(input, ctx)` returns an object, which becomes the step's output. Any other value becomes
`{ result }`. Errors thrown by plugin code fail the step without a retry. Sandbox errors (timeouts,
crashes, restarts) are retryable under the step's retry policy. `ctx.run` identifies the workflow
run. Admins can run an action by hand from the plugin's **Actions** tab
(`POST /plugins/:id/actions/:item/run`). Those runs are audited, with `ctx.run` set to `null`.

### Integration packs

```json
"packs": [{ "id": "job-queue", "path": "pack/job-queue.json" }]
```

A pack definition, in the `opsvorn-pack.json` format of [integrations.md](integrations.md), can ship
inside a plugin:

- while the plugin is installed, the pack appears as a custom pack in the integrations catalog;
- upgrades replace it;
- uninstalling the plugin removes it. The exception is an admin who installed the pack meanwhile:
  then it stays as an ordinary custom pack.

A plugin with only packs needs no code or `entry`.

## Packaging, signing and publishing

### Packages

A `.vgp` file is a gzipped ustar archive with these limits:

- at most 10 MB compressed and 10 MB unpacked;
- at most 500 files, and 5 MB per file;
- no links, devices, absolute paths or `..`.

The archive holds the manifest, the entry, the icon, the `ui/` files, packs and any other assets.
Archives with a single top folder, for example from `tar czf x.vgp my-plugin/`, are accepted.
`opsvorn-plugin pack` writes deterministic packages, byte for byte the same as the server's, and skips
dotfiles, `node_modules`, keys and `.vgp` files.

### Signatures

An optional `opsvorn-signature.json` holds `{ alg: "ed25519", keyId, publicKey, signature }`. The
signature covers the **content digest**: the sha256 of `path\0sha256(file)\n` lines for every file
except the signature, sorted by path. It therefore covers every byte the plugin ships, and stays
valid if the archive is recompressed. Public keys look like `ed25519:<base64>`. A key's id is the
first 16 hex characters of the sha256 of the raw key.

| Signature status | Installing |
| --- | --- |
| `trusted`: the key is in Plugins › Settings › Trusted publisher keys | Allowed. |
| `untrusted`: valid, but the key is unknown | The admin must trust the key (`trustKey: true`, or the checkbox in the review dialog). Opsvorn adds the key to the trusted list only after the install succeeds. |
| `unsigned` | Blocked, unless Settings › Allow unsigned plugins is on. Developer folders are always allowed. |
| `invalid`: tampered with, or a bad signature | Always blocked. |

`opsvorn-plugin keygen --out publisher` writes `publisher.pem` (the private key) and `publisher.pub`
(the `ed25519:…` public key that admins trust). In CI, pass the PEM in `OPSVORN_PLUGIN_KEY` instead
of `--key`.

### Registries

A registry is a static `registry.json`:

```json
{
  "name": "Acme plugins",
  "plugins": [
    {
      "id": "acme.inventory",
      "name": "Inventory",
      "description": "…",
      "author": "Acme SRE",
      "categories": ["Checks"],
      "keywords": ["inventory"],
      "homepage": "https://acme.example/opsvorn",
      "icon": "data:image/svg+xml;base64,…",
      "versions": [
        {
          "version": "1.2.0",
          "url": "acme.inventory-1.2.0.vgp",
          "sha256": "…",
          "size": 18231,
          "opsvorn": ">=0.1.0",
          "publishedAt": "2026-12-01T10:00:00Z",
          "permissions": { "network": ["inventory.acme.example"] }
        }
      ]
    }
  ]
}
```

- **Writing it:** `opsvorn-plugin registry <folder> [--base-url https://plugins.acme.example] [--name "Acme plugins"]`
  writes `registry.json` for the `.vgp` files in a folder. Host the folder anywhere that serves
  static files.
- **URLs:** relative `url`s resolve against the `registry.json` URL.
- **Integrity:** downloads must match `sha256` before they reach review.
- **Network:** indexes and packages are fetched through the same guarded client plugins use, so an
  internal registry host must be in Allowed private hosts.
- **Caching:** indexes are cached for 5 minutes. Admins can refresh the marketplace.
- **The sample registry:** the built-in registry `builtin:sample` packs `examples/plugins` on
  demand. It signs the packages with a key derived from the server secret, which is not trusted
  until an admin trusts it, like any publisher's key. `OPSVORN_PLUGINS_EXAMPLES_DIR` points it at
  another folder.

## Installing and operating

- **Sources:**
  - **upload**: drop a `.vgp` file in Plugins, or `POST /plugins/review` with an
    `application/octet-stream` body;
  - **URL**: `{ url }`;
  - **registry**: `{ registry, pluginId, version? }`, or Install in the marketplace;
  - **developer folder** (`OPSVORN_PLUGINS_DEV_DIR`): Plugins › Developer packs the folder
    unsigned and installs it, with the permissions approved by the admin who loads it.
  - The CLI's `opsvorn-plugin install <file | folder>` runs the same review and asks for
    confirmation (`--yes` skips the prompt, `--trust-key` trusts the publisher key).
- **Enable and disable** (`PATCH /plugins/:id { enabled }`): disabling stops the sandbox. The
  plugin's check types, channel types, actions, data sources and panels disappear. Monitors that
  use it report "Plugin … is not installed or is disabled".
- **Settings and secrets** (`PUT /plugins/:id/settings`, `PUT /plugins/:id/secrets/:name`):
  - saving restarts the plugin with the new values;
  - a plugin that misses a required setting or secret shows **Needs configuration** and does not
    run.
- **Team limits** (`PATCH { teams: […] }`): only members of those teams see the plugin and its
  contributions. Admins see everything. An empty list means everyone.
- **Auto-update** (`PATCH { autoUpdate: 'off' | 'patch' | 'minor' | 'major' }`): applies to
  plugins installed from a registry.
  - Once an hour, the leader installs the newest compatible, non-prerelease version within the
    channel.
  - It skips (and logs) versions that add permissions, are signed by an untrusted key, or have
    blockers.
- **Versions and rollback** (`POST /plugins/:id/rollback { version, permissions? }`): the last 5
  versions are kept. A rollback that needs permissions beyond the approved ones asks for them.
- **Restart** (`POST /plugins/:id/restart`): restarts the sandbox right away. The last error is
  cleared when it starts cleanly, or replaced by the new one.
- **Uninstall** (`DELETE /plugins/:id`):
  - it is refused while monitors or channels use the plugin; `?force=1` uninstalls anyway and
    leaves them failing;
  - it removes the plugin's versions, storage, logs and usage, and any pack it shipped.
- **Observability:**
  - every installed plugin shows its status, which is one of `running`, `ready`, `loading`,
    `disabled`, `needs-config`, `error`, `backoff` (restarting after a crash) or `killswitch`;
  - the Logs tab (admins) shows the plugin's own log lines plus lifecycle events. Logs are kept
    for 7 days, at most 5000 per plugin;
  - the Usage tab counts calls, errors and time per contribution per hour, kept for 30 days.
- **Multiple instances:** every server instance reconciles its loaded plugins with the database
  every 5 seconds, so installs, upgrades and setting changes made on one instance reach all of
  them. Pruning and auto-updates run on the leader.

| Environment variable | Effect |
| --- | --- |
| `OPSVORN_PLUGINS_DISABLED=1` | The kill switch. No plugin code runs, and plugin check types, channel types and actions report the plugin as disabled. Installs and settings still work, so you can fix or remove a bad plugin. |
| `OPSVORN_PLUGINS_DEV_DIR=/path` | Developer mode: a folder of plugin folders that admins can load and reload from Plugins › Developer. |
| `OPSVORN_PLUGINS_EXAMPLES_DIR=/path` | The folder the built-in sample registry serves. The default is `examples/plugins`, and the registry is empty when the folder is missing, for example in a slim Docker image. |

## Security model

A plugin is untrusted code from a third party. The layers:

1. **Review.** Nothing runs before an admin approves the permissions. Signatures tie a package to a
   publisher key, and tampering invalidates the signature.
2. **Process isolation.** Each plugin runs in its own `worker_threads` worker, which has a heap
   limit, a stack limit and no inherited environment.
3. **Realm isolation.** Inside the worker, plugin code runs in a `vm` context created with
   `codeGeneration: { strings: false, wasm: false }`. There are no Node globals. A hardened prelude
   builds the API from frozen null-prototype objects. The bridge passes only primitive strings, so
   no host object, function or prototype is ever reachable. Errors are rebuilt in the realm.
4. **Capability checks on the host.** Every host call is checked against the approved permissions:
   - fetches go through an SSRF guard that resolves DNS itself and pins the checked address;
   - secrets resolve only for declared names;
   - storage is scoped to the plugin;
   - metric tags always include `plugin:<id>`;
   - JSON coming out of a plugin is parsed with prototype keys dropped.
5. **Resource limits.** Calls have timeouts, a busy worker is killed, the in-flight queue is
   bounded, payloads are size-limited, and crashes back off.
6. **UI isolation.** Panels run in sandboxed opaque-origin frames under a strict CSP with no
   network access. Icons are served with a script-free CSP.
7. **Audit.** Every install, upgrade, rollback, enable, disable, settings change, secret change,
   key trust, restart, uninstall and manual action run is written to the audit log.

`apps/server/test/plugins-sandbox.test.ts` is the escape suite. It checks that plugin code cannot
get `process` or a host `Function`, whether through `this.constructor.constructor`, the prototypes
of every API object and error, async functions, generators, stack-trace hooks or `import()`. It also
covers:

- polluting host prototypes;
- leaking host objects;
- infinite loops, both synchronous and in promises and timers;
- memory bombs;
- undeclared hosts and private addresses.

## HTTP API

All routes are under `/api/v1`. Members can read the plugins their teams may use. Changes need the
admin role.

| Route | Role | |
| --- | --- | --- |
| `GET /plugins` | viewer | Installed plugins with status, usage and errors, plus `killSwitch`, `devMode` and `opsvornVersion`. |
| `GET /plugins/contributions` | viewer | Check types, notifiers, data sources, panels and actions of enabled plugins. |
| `GET /plugins/marketplace?q=&category=&registry=&refresh=1` | viewer | Registry listings, with installed and upgrade state. |
| `GET /plugins/:id` | viewer | Details: manifest, settings fields, secrets (set or unset), contributions, versions and permissions. |
| `GET /plugins/:id/icon` | viewer | The icon. |
| `GET /plugins/:id/usage?hours=` | viewer | Usage per contribution per hour. |
| `POST /plugins/:id/datasources/:item/query` | viewer | Runs a data source query. |
| `GET /plugins/:id/logs?level=&before=&limit=` | admin | The plugin's log. |
| `GET`, `PUT /plugins/config` | admin | Allow unsigned, trusted keys and allowed private hosts. |
| `PUT /plugins/registries` | admin | The registry list. |
| `POST /plugins/review` | admin | Reviews an upload (octet-stream body), `{ url }` or `{ registry, pluginId, version? }`. |
| `POST /plugins/install` | admin | `{ token, permissions, trustKey?, enable? }`. |
| `GET /plugins/dev`, `POST /plugins/dev/load` | admin | Developer folders, and `{ folder }` to load one. |
| `PATCH /plugins/:id` | admin | `{ enabled?, autoUpdate?, teams? }`. |
| `PUT /plugins/:id/settings` | admin | Saves the settings. Masked secrets keep their stored values. |
| `PUT /plugins/:id/secrets/:name` | admin | `{ value }` sets a secret. `null` clears it. |
| `POST /plugins/:id/rollback` | admin | `{ version, permissions? }`. |
| `POST /plugins/:id/restart` | admin | Restarts the sandbox. |
| `DELETE /plugins/:id?force=1` | admin | Uninstalls the plugin. |
| `POST /plugins/:id/checks/:item/test` | admin | `{ config, timeoutMs? }` runs a check once. |
| `POST /plugins/:id/actions/:item/run` | admin | `{ input }` runs an action once (audited). |

Panel files are served outside the API at `GET /plugins/:id/ui/:token/*`. The token is signed per
plugin version and expires, because the frame has no session.

Sandbox errors map to HTTP statuses as follows:

- `504`: a timeout;
- `422`: the plugin threw an error;
- `503`: the plugin crashed, is restarting or is busy.

## Examples

These are in `examples/plugins/`, and the "Opsvorn examples" registry serves them all. Each has a
README.

| Plugin | Contributes | Shows |
| --- | --- | --- |
| `opsvorn.json-field-check` | Check type | Asserts on one field of a JSON API response. Optionally writes the value as a metric. Version 1.0.0 is kept in `_archive` to demo upgrades. |
| `opsvorn.dns-over-https` | Check type | Resolves a record over DNS-over-HTTPS and compares the answers. |
| `opsvorn.statuspage` | Check type, data source | Watches a vendor's Atlassian Statuspage components. |
| `opsvorn.matrix-notifier` | Notifier | Formatted messages to a Matrix room, with an access token secret. |
| `opsvorn.zulip` | Notifier | One Zulip topic per service. |
| `opsvorn.csv-over-http` | Data source | Charts or tabulates a CSV file from any URL. |
| `opsvorn.release-notes` | Panel, data source, action | A CI action publishes releases to plugin storage, and a timeline panel shows them on dashboards. |
| `opsvorn.oncall-clock` | Panel | The local time of every on-call location, and who is in working hours. Uses settings. |
| `opsvorn.signed-webhook` | Action | POSTs JSON with an HMAC-SHA256 signature. Uses `ctx.crypto` and a secret. |
| `opsvorn.job-queue-pack` | Pack | A job-queue integration pack with a dashboard and monitors, and no code. |

## Testing a plugin

- **Static checks:** `opsvorn-plugin validate [--strict]`. It checks:
  - the manifest (with the same rules as the server) and the referenced files;
  - that the entry compiles in strict mode;
  - that the exported ids match the contributions;
  - that the code calls `require` only for the SDK.
- **A developer folder** gives the fastest loop: edit, click Load, then test from the Check types,
  Actions or Data sources tab. Check the Logs tab for `ctx.log` output and errors.
- **Server tests** use the same machinery. `apps/server/test/plugins-contrib.test.ts` shows how to
  install a package and drive a monitor, a channel, a data source and an action end to end against
  a local fake server.

## Known limitations

- Plugin checks run on the server, not on remote runners.
- Review tokens are kept in memory on the instance that created them, so an install must go to the
  same instance as its review.
- Uninstalling with `force` leaves the monitors and channels that used the plugin in place. They
  fail until you remove them.
- Panel URLs expire after 6–18 hours. A dashboard left open longer needs a reload.
- Manifests stored before field order was recorded show fields in the database's key order until
  the plugin is reinstalled.
