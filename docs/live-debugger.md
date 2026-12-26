# Live debugger

The live debugger answers “what does this line see in production?” without a new version. You name a
file and a line, and running processes start to write a log message or a metric each time they pass it.
Nothing is deployed or restarted, your code doesn't change, and requests carry on.

It works with the Opsvorn SDKs for Node.js (18.19 or newer) and Python (3.12 or newer), from version
0.2.0 of each SDK.

## Switch it on

The debugger is off until you set one variable and restart the service once:

```sh
# Node.js
OPSVORN_DEBUGGER=1 node -r @opsvorn/sdk-node/register server.js

# Python
OPSVORN_DEBUGGER=1 opsvorn-run gunicorn shop.wsgi
```

In code it is `init({ debugger: true })` for Node.js and `init(debugger=True)` for Python. The variable of
Datadog's SDKs, `DD_DYNAMIC_INSTRUMENTATION_ENABLED`, works too.

**Live debugger → Set up** shows the processes that have connected.

## Add a point

Choose **Add a point** in the live debugger, then a log point or a metric point. In the details of an
error, each line of your own code in the stack trace also has a link that fills in the service, file and
line.

| Field | What to enter |
|---|---|
| File and line | The end of the path is enough, such as `src/orders.js`. With source maps, use the original file and line. If the line holds no code, the next line that does is used, and the page shows which |
| Message | Text with values in braces: `Order {order.id} has {order.items.length} items`. Write `{{` and `}}` for real braces |
| Record the variables as well | Keeps all variables of the line and the calls that led there, once a second at most |
| Metric, type and value | A `count` adds up runs or a value, a `gauge` keeps the latest value, a `distribution` keeps percentiles |
| Only when | A condition, such as `order.total > 100 && order.coupon == null` |
| Remove it after | 15 minutes to 7 days. The point then leaves the processes by itself |

Processes ask for changes every five seconds. The page of a point lists each process and says whether
the point is set, waits for its file to be loaded, or can't be set and why.

## Where the records go

- **On the page of the point:** the newest 500, with their variables, stack and trace, for 14 days.
- **In [logs](telemetry/logs.md)**, as `source:debugger` with the service, host and trace. Variables are
  attributes: `source:debugger @vars.order.total:>100`. Log monitors and dashboards work with them.
- **In [metrics](telemetry/metrics.md)**, under the name you gave a metric point.

## Expressions

Messages, values and conditions share a small language. It reads variables and calculates; it can't call
your functions or change anything.

| | |
|---|---|
| Read | `order.items[0].price`, `headers["content-type"]`, `this.queue`, `self.queue` |
| Compare | `==` `!=` `<` `<=` `>` `>=`, `"tea" in names` |
| Combine | `&&` `\|\|` `!`, or `and` `or` `not` |
| Calculate | `+` `-` `*` `/` `%` |
| Text and lists | `order.items.length` or `len(order.items)`, `contains(name, "tea")`, `startsWith(path, "/api")`, `endsWith(path, ".pdf")` |
| Fixed values | `"text"`, `12.5`, `true`, `null`, or `True`, `None` |

- A field, key or position that doesn't exist reads as nothing (`null`, `None`) instead of failing, and so
  does everything after it. A variable that doesn't exist is an error, which the page shows.
- `/`, `%` and what counts as true follow the language of the process.
- Getters and Python properties are never run, because they are code of your application. They are shown
  as skipped.

## What it can't see

Everything is checked inside your process, before anything is sent:

- Variables, fields and keys with names such as `password`, `token`, `secret`, `authorization`, `cookie`,
  `card_number` or `session_id` are hidden, and so is the value that follows such a name in a list, as in
  raw HTTP headers. They can't be used in messages or conditions either.
- Passwords in addresses such as `postgres://app:…@db/orders` and credentials after `Bearer` or `Basic` are
  masked.
- Add names with `OPSVORN_DEBUGGER_REDACTED_NAMES=customer_note,tax_id`. The variable of Datadog's SDKs,
  `DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS`, is read as well.
- The rules of the [sensitive data scanner](telemetry/pipelines.md) apply to records when they arrive.

Everyone in the organization can see points and records. Responders, admins and owners can add, change
and stop them, and the audit log keeps who did.

## What it costs

| Per run of the line | Node.js | Python |
|---|---|---|
| A message | about 60 µs | about 3 µs |
| With a condition that isn't met | about 60 µs | about 5 µs |
| All variables, once a second at most | 0.2 to 1 ms | about 0.15 ms |

Measured on an Apple M1 Pro. A line that runs more than 300 times a second is looked at for part of the
time only. The page then says “sampled”, and counts are lower than the real ones. Lines without a point
cost nothing.

## Limits

- 20 active points per service, 50 messages a second per point and process.
- Variables are recorded three levels deep, with 50 items per list, 60 fields per object and 500 characters
  per text.
- In Node.js, points work on the main thread, not in worker threads. They rest while the process is open to
  another debugger (`--inspect`), because both would stop at each other's lines.
- In Python, points can't be set in code that was made with `exec` without a file, or in extensions
  written in C.

## API

| | |
|---|---|
| `GET /api/v1/debugger/services` | Services whose processes have connected |
| `GET /api/v1/debugger/probes?state=active&service=shop` | Points; `state=ended` for past ones |
| `POST /api/v1/debugger/probes` | Adds a point |
| `GET`, `PATCH`, `DELETE /api/v1/debugger/probes/:id` | One point. `{"enabled": false}` stops it, `{"minutes": 60}` starts or extends it |
| `GET /api/v1/debugger/probes/:id/snapshots?q=tea&limit=50` | Its records, newest first |

```sh
curl https://opsvorn.example.com/api/v1/debugger/probes \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'content-type: application/json' \
  -d '{"service":"shop","kind":"log","file":"src/orders.js","line":42,
       "message":"Order {order.id}: {order.total}","condition":"order.total > 100","capture":true,"minutes":60}'
```

The SDKs use three more endpoints with an ingest key: `GET /v1/debugger/probes`,
`POST /v1/debugger/status` and `POST /v1/debugger/snapshots`.
