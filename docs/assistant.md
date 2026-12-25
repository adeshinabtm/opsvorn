# AI assistant

Opsvorn AI answers on-call questions from the data Opsvorn already has: alerts, incidents, on-call
schedules, monitors, metrics, logs, traces, change events, insights, dashboards and SLOs. Every
claim in an answer carries a numbered citation that opens the exact view behind it, such as the log
search, trace list or metric query with the time range that produced the fact. It can also
investigate an alert or incident, turn a question into a logs, traces or metrics query, write
incident summaries, postmortem drafts and shift handoffs, and propose changes like acknowledging an
alert or creating a monitor. Proposed changes are applied only after a person confirms them.

You can bring your own model. Opsvorn works with any OpenAI-compatible endpoint (OpenAI, Azure OpenAI,
Ollama, vLLM, LM Studio, OpenRouter, Groq, Mistral) and with Anthropic. Without a key, a built-in
offline model answers. It is deterministic: it picks tools from keywords and the page you are on and
writes the answer from the tool results. Demos, air-gapped installs and tests therefore work out of
the box, and the citations are as precise as with a hosted model.

The same tools are available to AI clients outside Opsvorn through an MCP server at `/mcp`. VS Code
with GitHub Copilot, Claude Code, Claude Desktop and Cursor can query Opsvorn with an API key.

| Where | What |
| --- | --- |
| `apps/server/src/assistant/` | Agent loop, model clients, tools, chat, investigations, queries, summaries, documents, prompts, evals, usage, redaction and the MCP server |
| `apps/server/src/api/assistant.ts` | REST API under `/api/v1/assistant` and the `POST /mcp` endpoint |
| `apps/server/src/shared/assistant.ts` | Types shared with the web app (`@shared/assistant`) and settings defaults |
| `apps/web/src/pages/assistant/` | UI under `/assistant`, the launcher panel, the Investigate button and the Ask AI query box |
| `apps/server/test/ai-*.test.ts` | Tests |
| `apps/server/scripts/dev-ai.ts`, `scripts/demo-ai.ts` | Dev server and demo data |

```mermaid
flowchart LR
  U[Launcher / chat page] -->|"POST /assistant/chat (SSE)"| C[chat.ts]
  IB[Investigate button] -->|POST /assistant/investigations| I[investigate.ts]
  AQ[Ask AI in explorers] -->|POST /assistant/query| Q[nlquery.ts]
  SM[Summaries] -->|POST /assistant/summaries| S[summaries.ts]
  MC[VS Code / Claude / Cursor] -->|"POST /mcp (JSON-RPC)"| M[mcp.ts]
  C --> A[agent.ts<br>tool loop]
  I --> A
  EV[evals.ts] --> A
  A -->|chat + tool calls| P[providers.ts<br>OpenAI-compatible / Anthropic / built-in]
  A --> T[tools.ts<br>permission check, timeout, cap]
  M --> T
  T --> R[tools-read.ts<br>21 read tools]
  T --> W[tools-write.ts<br>4 write tools]
  R --> D[(alerts, incidents, schedules,<br>monitors, SLOs, dashboards)]
  R --> TS[(metrics, logs, spans,<br>events, insights)]
  A -->|redact.ts| P
  A --> UG[(ai_usage)]
```

The files in `assistant/`:

| File | Does |
| --- | --- |
| `agent.ts` | The tool loop shared by chat, investigations and evals: the model asks for tools, they run in parallel, the results go back, and this repeats until it answers |
| `providers.ts`, `demo-model.ts` | Streaming model clients with tool calling: OpenAI-compatible chat completions, Anthropic messages and the built-in model |
| `tools.ts`, `tool-kit.ts`, `tools-read.ts`, `tools-write.ts` | The tool registry and runner, plus the tools. Each tool result has a summary, facts, suggested next steps and citations |
| `chat.ts` | Conversations, the streamed answer and confirming proposed actions |
| `investigate.ts`, `similar.ts`, `targets.ts` | Investigations, similar past incidents, and mapping alerts and incidents to telemetry services |
| `nlquery.ts` | Natural language to the query languages of the logs, traces and metrics explorers |
| `summaries.ts`, `documents.ts` | Summaries and the documents they are saved as |
| `prompts.ts`, `evals.ts`, `usage.ts` | Prompt library, eval suite, and token and cost accounting |
| `settings.ts`, `redact.ts` | Settings, provider connections with sealed keys, and redaction |
| `mcp.ts`, `runtime.ts` | MCP server and background loops |

## What it does

**Chat** (`/assistant` and the launcher on every page). You ask a question in plain language. The
assistant calls tools and streams an answer with numbered citations such as `[2]`. A citation opens
the exact view behind the claim. The launcher sends the page you are on as context, such as the
alert, incident, service, trace, dashboard, explorer query or time range. Then "why is this
failing?" needs no further detail. Each answer shows the tool calls it made, the model that
answered, tokens, cost and follow-up suggestions. Conversations are private to their author. They
can be renamed, pinned, searched and saved as a notebook.

**Proposed actions.** Write tools never change anything during an answer. They return a diff card,
for example "Acknowledge alert #12" or a new monitor with its query, threshold and notification
policy. The person who asked can then apply or dismiss it. Applying runs the change as that person.
The tool's role requirement and the normal audit log apply.

**Investigations** (the Investigate button on alerts and incidents, and `/assistant/investigations`).
Given an alert or an incident, the assistant gathers findings from the window before it started:
- deploys and config changes
- new error patterns
- failing requests and the attributes they share (version, host, region, endpoint)
- upstream and downstream dependencies, with error rates measured from just before the start, so
  an hour of healthy calls does not dilute a dependency that broke when the incident began
- anomalies and monitor failures
- similar past incidents and how they were resolved

It then ranks hypotheses for the cause, each with a confidence and the evidence behind it.
Corroboration raises a hypothesis: a failing dependency scores higher when error messages,
Insights anomalies or a similar past incident point at it too. A dependency that itself calls a
failing dependency scores lower, because it is probably passing that failure on. A responder can
post the result to the incident timeline or the alert log. An admin can turn on automatic
investigations for new critical (or critical and high) alerts. They are posted by "Opsvorn AI".

**Natural language to query** (the "Ask AI" box in the logs, traces and metrics explorers). The
assistant turns "errors from checkout in the last 4 hours by host" into the explorer's query
language. Every query is checked with the explorer's own parser before it is returned. A query that
does not parse comes back with `valid: false` and the error.

For metrics, the built-in model picks the metric whose name best fits the words in the question:
- A percentile ("p95") favors distribution metrics, since only they have percentiles.
- A named service favors metrics that carry a service tag. So "p95 checkout latency" picks
  `http.server.request.duration`, not a redis latency gauge.
- Group-by words map to tag keys, including dotted OpenTelemetry keys ("by route" →
  `http.route`). When a metric has no region tag, "by region" falls back to the availability
  zone, and the explanation says so.

**Summaries and documents.** These summary kinds are available:
- incident status summaries
- postmortem drafts
- on-call handoffs (what happened in the last N hours)
- alert-storm reports

Their facts come from the same tools as chat, so they are cited too. Times are written in the
author's time zone, and timeline headings name that zone. A hosted model rewrites the draft for
readability but is told not to add facts. Saved summaries and notebooks are listed under
`/assistant/documents`. They are readable by everyone who can see the underlying incident. The
author and admins can edit them.

**Prompt library** (`/assistant/prompts`). There are built-in prompts for common on-call questions
plus the team's own prompts. Using a prompt counts it, so the most used ones are listed first.

**Evals** (`/assistant/evals`, admins). This is a fixed set of 16 on-call questions, each with the
tools a good answer must call. Run it against a provider before you switch models or change the
instructions. Writes are only proposed during evals and never applied.

**Usage** (`/assistant/usage`). It shows requests, tokens, cost, errors and MCP calls by day,
feature, model and person, the most used tools, recent MCP calls, and today's tokens against the
daily limit. Everyone sees their own usage. Admins can see everyone's.

## Models

Admins connect models under **Assistant → Settings**. The provider form has presets:

| Preset | Kind | Base URL |
| --- | --- | --- |
| OpenAI | `openai` | `https://api.openai.com/v1` (default) |
| Anthropic | `anthropic` | `https://api.anthropic.com` (default) |
| Azure OpenAI | `openai` | `https://RESOURCE.openai.azure.com/openai/deployments/DEPLOYMENT`, with the `apiVersion` option (sent as `?api-version=` with an `api-key` header) |
| Ollama | `openai` | `http://localhost:11434/v1` (no key) |
| vLLM / LM Studio | `openai` | `http://localhost:1234/v1` (no key) |
| OpenRouter, Groq, Mistral | `openai` | their OpenAI-compatible endpoints |

The model has to support tool calling for chat, investigations and evals. Ask AI queries and
summaries work with any chat model. **Test** sends a short tool-calling request and reports the
latency and whether tools worked. The model field lists the ids that the endpoint's `GET /models`
returns.

- **Per-feature models.** Chat, investigations, Ask AI queries and summaries can each use a
  different provider. A feature without its own provider uses the default provider, or the built-in
  model when none is enabled.
- **Options.** Temperature, max output tokens, request timeout (90 s by default) and prices in USD
  per million tokens. Without prices, cost comes from the LLM price book that LLM Observability
  uses.
- **Keys** are sealed with the server secret before they are stored. The API only returns a masked
  key.
- **Instructions.** Extra text added to the system prompt, for example what your services do or what
  each severity means.

## Permissions, safety and limits

- Tools run as the person asking. A viewer can ask anything but can only apply viewer-level writes,
  such as saving a notebook. Acknowledging alerts, adding incident notes and creating monitors need
  the responder role. Private incidents stay hidden from people who cannot see them, including in
  similar-incident matches and summaries.
- Over MCP, tools run as the API key's owner with the key's role. Admins can turn off write tools
  over MCP (`mcpWrites`) or the whole MCP server (`mcpEnabled`).
- **Redaction** (on by default) masks secrets and personal data in tool results before they go to a
  configured provider. This covers bearer and basic credentials, `password=`, `token:` and similar
  key-value pairs, JWTs, keys in well-known formats (OpenAI, Anthropic, Stripe, AWS, GitHub, Slack,
  Google, Opsvorn), emails, card numbers (Luhn-checked) and IP addresses.
  The built-in model runs inside Opsvorn and gets unredacted results.
- **Limits:**
  - `maxSteps` tool rounds per answer (6 by default, 1 to 12)
  - 6 tool calls per round
  - 30 s per tool
  - 12,000 characters per tool result
  - an optional daily token limit per person across all features (`dailyTokenLimit`). Past it, the
    API answers 429 until midnight UTC
  - 300 MCP requests per minute per person
- Usage rows are kept for 90 days.

## API

The API is under `/api/v1` and uses the session cookie or an API key (`Authorization: Bearer vgl_…`,
created under Profile → API keys).

| Method and path | Role | Does |
| --- | --- | --- |
| `GET /assistant/status` | viewer | Whether it is on, the model per feature, tool count, MCP URL |
| `GET /assistant/tools` | viewer | Every tool with its role and whether you can use it |
| `GET`, `PUT /assistant/settings` | admin | Settings (`PUT` takes a partial object) |
| `GET`, `POST /assistant/providers`, `PATCH`, `DELETE /assistant/providers/:id` | admin | Provider connections |
| `POST /assistant/providers/test`, `POST /assistant/providers/:id/test` | admin | Test an unsaved form or a saved provider |
| `POST /assistant/providers/models` | admin | Model ids offered by an endpoint |
| `POST /assistant/chat` | viewer | Ask. Streams Server-Sent Events, or JSON with `?stream=0` |
| `GET /assistant/conversations`, `GET`, `PATCH`, `DELETE /assistant/conversations/:id` | viewer | Your conversations (`?q=` searches; `PATCH` takes `title`, `pinned`) |
| `POST /assistant/actions/:messageId/:actionId/apply` or `/dismiss` | viewer + the tool's role | Confirm or dismiss a proposed action |
| `POST /assistant/query` | viewer | `{source: logs \| spans \| metrics, text, current?}` → `{source, query, valid, error, explanation, range, provider}` |
| `POST /assistant/summaries` | viewer | `{kind: incident \| postmortem \| handoff \| alert_storm, ref?, hours?, save?}` |
| `GET`, `POST /assistant/investigations`, `GET /assistant/investigations/:id` | viewer | `{targetType: alert \| incident, ref, wait?}`. 202 while it runs. With `wait`, the request is held for up to 120 s |
| `POST /assistant/investigations/:id/post` | responder | Post the result to the incident timeline or the alert log |
| `GET`, `POST /assistant/documents`, `GET`, `PATCH`, `DELETE /assistant/documents/:id` | viewer | Saved documents (`?kind=`, `?q=`) |
| `GET`, `POST /assistant/prompts`, `PATCH`, `DELETE /assistant/prompts/:id` | viewer to read, responder to change | Prompt library |
| `POST /assistant/prompts/:id/use` | viewer | Count a use (built-in ids are `builtin-*`) |
| `GET`, `POST /assistant/evals`, `GET /assistant/evals/:id` | admin | Eval cases and runs (`{providerId?, cases?, wait?}`) |
| `GET /assistant/usage` | viewer | `?days=30`. `?all=1` shows everyone (admins) |

Asking a question with a streamed answer:

```sh
curl -N http://localhost:3000/api/v1/assistant/chat \
  -H "Authorization: Bearer $OPSVORN_KEY" -H 'Content-Type: application/json' \
  -d '{"message":"Why are card payments failing?","context":{"incidentRef":"INC-3"}}'
```

Each `data:` line is one JSON event. The types are `start` (conversation id and model), `tool_start`
and `tool` (a tool call and its citations), `action` (a proposed change), `delta` (answer text),
`done` (the stored message with its citations, tool calls, tokens and cost) and `error`. Pass
`conversationId` from `start` to continue the conversation. With `?stream=0` the response is
`{conversationId, title, userMessageId, message}`.

Turning a question into a log query:

```sh
curl http://localhost:3000/api/v1/assistant/query \
  -H "Authorization: Bearer $OPSVORN_KEY" -H 'Content-Type: application/json' \
  -d '{"source":"logs","text":"errors from checkout mentioning stripe in the last 4 hours"}'
# {"source":"logs","query":"service:checkout status:error stripe","valid":true,"error":null,
#  "explanation":"Logs where service is checkout, status is error and the message contains \"stripe\".","range":"4h",...}
```

Investigating an incident and posting the result:

```sh
curl http://localhost:3000/api/v1/assistant/investigations \
  -H "Authorization: Bearer $OPSVORN_KEY" -H 'Content-Type: application/json' \
  -d '{"targetType":"incident","ref":"INC-3","wait":true}'
curl -X POST http://localhost:3000/api/v1/assistant/investigations/$ID/post \
  -H "Authorization: Bearer $OPSVORN_KEY"
```

Saving an on-call handoff for the last 12 hours:

```sh
curl http://localhost:3000/api/v1/assistant/summaries \
  -H "Authorization: Bearer $OPSVORN_KEY" -H 'Content-Type: application/json' \
  -d '{"kind":"handoff","hours":12,"save":true}'
```

## MCP server

`POST /mcp` speaks the Model Context Protocol over Streamable HTTP. It is stateless and answers with
JSON (no server-initiated messages). It supports protocol versions `2025-06-18`, `2025-03-26` and
`2024-11-05`. Authenticate with an Opsvorn API key. Clients from a browser must send an `Origin` that
matches the server (DNS-rebinding protection). **Assistant → MCP server** shows the URL, creates a
key and has copyable setup for each client.

| Method | Returns |
| --- | --- |
| `initialize`, `ping` | Server info and capabilities |
| `tools/list`, `tools/call` | The assistant's tools that the key's role allows. A result is text: the summary, the facts, numbered sources with their links, then the data as JSON |
| `resources/list`, `resources/templates/list`, `resources/read` | `opsvorn://overview`, `opsvorn://incidents/open`, `opsvorn://alerts/open`, `opsvorn://oncall`, `opsvorn://monitors/problems`, dashboards, saved documents, and the templates `opsvorn://incidents/{key}`, `opsvorn://alerts/{id}`, `opsvorn://services/{name}`, `opsvorn://dashboards/{id}`, `opsvorn://documents/{id}` |
| `prompts/list`, `prompts/get` | The prompt library |

VS Code (GitHub Copilot agent mode), `.vscode/mcp.json`:

```json
{
  "servers": {
    "opsvorn": {
      "type": "http",
      "url": "https://opsvorn.example.com/mcp",
      "headers": { "Authorization": "Bearer vgl_..." }
    }
  }
}
```

Claude Code:

```sh
claude mcp add --transport http opsvorn https://opsvorn.example.com/mcp \
  --header "Authorization: Bearer vgl_..."
```

Claude Desktop (`claude_desktop_config.json`, through the `mcp-remote` bridge):

```json
{
  "mcpServers": {
    "opsvorn": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://opsvorn.example.com/mcp", "--header", "Authorization:${OPSVORN_AUTH}"],
      "env": { "OPSVORN_AUTH": "Bearer vgl_..." }
    }
  }
}
```

Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "opsvorn": { "url": "https://opsvorn.example.com/mcp", "headers": { "Authorization": "Bearer vgl_..." } }
  }
}
```

Plain JSON-RPC:

```sh
curl -s https://opsvorn.example.com/mcp \
  -H "Authorization: Bearer $OPSVORN_KEY" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_oncall","arguments":{}}}'
```

## Data model

Times are `timestamptz`. Settings are one JSON document under the `ai.settings` key of the settings
table.

| Table | Holds |
| --- | --- |
| `ai_providers` | Connections: kind, base URL, model, sealed key, options, default flag, last use and error |
| `ai_conversations`, `ai_messages` | Chat history with tool calls, citations, proposed actions, context, model, tokens, cost and duration per message |
| `ai_investigations` | Target, status, trigger (manual or auto), findings, hypotheses, steps, citations, model and tokens, when it was posted |
| `ai_documents` | Notebooks, incident summaries, postmortem drafts, handoffs and alert-storm reports (Markdown with citations) |
| `ai_prompts` | The team's prompts. Use counts (including built-ins) are in the `ai.prompt_uses` setting |
| `ai_eval_runs` | Eval runs per provider with per-case results |
| `ai_usage` | One row per model call or MCP tool call: user (empty for automatic runs), feature, via (web, api or mcp), model, tool, tokens, cost, duration, ok. Kept for 90 days |

Background loops (`runtime.ts`, leader only):
- `ai-auto-investigate` runs every minute. It investigates fresh alerts of the configured severity,
  up to 3 per minute, each one once.
- `ai-stale-runs` marks investigations and eval runs that a restart interrupted as failed.
- `ai-usage-retention` runs daily.

## Development

`pnpm --filter @opsvorn/server exec tsx scripts/dev-ai.ts` (after `pnpm build`) starts Opsvorn in memory
on port 4029 (`PORT` overrides it) with the payments-outage story:
- users with every role
- schedules, escalation policies, services and the service catalog
- alerts, two resolved past incidents and a live one ("Card payments failing for some customers")
- 24 hours of telemetry that keeps flowing

The script `scripts/demo-ai.ts` (also part of `pnpm demo`) seeds the assistant itself:
- instructions
- team prompts and use counts
- a handoff
- once the telemetry is in, conversations about the outage, a posted investigation, an incident
  summary and an eval run

Sign in as `dev@example.com` / `opsvorn-dev-pass`. `grace@example.com` is an admin, `katherine@` and
`alan@` are responders and `mary@` is a viewer, all with the same password. Then open
`/assistant`. Everything runs on the built-in model until you add a provider.

The tests are `apps/server/test/ai-*.test.ts`:
- `ai-unit` covers redaction, model output helpers, result caps, eval scoring, text matching,
  investigation ranking and the built-in model
- `ai-providers` covers provider settings, plus chat, queries and summaries against fake
  OpenAI-compatible and Anthropic servers
- `ai-api` covers the REST API with its permissions: settings, chat, confirmed writes,
  investigations, queries, summaries, documents, prompts, evals and usage
- `ai-mcp` covers the MCP handshake, access, tools, resources, prompts and usage
