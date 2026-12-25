# LLM Observability

Opsvorn records every step of an LLM application (chat bots, RAG pipelines, agents): each model call,
tool call, retrieval and agent step, with its prompt and response, tokens, cost, latency and errors.
It runs quality and safety checks on each step and links it to the full APM trace. Token counts,
costs and request counts also become `llm.*` metrics, so metric monitors, dashboards and spending
budgets work on LLM traffic.

There is no Opsvorn SDK to install. Opsvorn reads the spans that existing instrumentation already sends
to its OTLP intake: OpenTelemetry GenAI semantic conventions, OpenLLMetry (Traceloop), OpenInference
(Arize Phoenix) and the Vercel AI SDK's `gen_ai.*` spans. Mixed traces are fine. LLM spans also stay
ordinary APM spans.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/llm/` | Extraction, content handling, pricing, checks, evaluations, queries, metrics, retention and background jobs |
| `apps/server/src/api/llm.ts` | REST API under `/api/v1/llm` |
| `apps/server/src/shared/llm.ts` | Types shared with the web app (`@shared/llm`), flags, settings defaults and LLM span detection |
| `apps/web/src/pages/llm/` | UI under `/llm` |
| `apps/web/src/pages/apm/trace/SpanDetail.tsx` | The LLM tab of the APM span panel |
| `apps/server/test/llm-*.test.ts` | Tests |
| `apps/server/scripts/dev-llm.ts` | Dev server with simulated LLM traffic |

```mermaid
flowchart LR
  sdk[OTel GenAI / OpenLLMetry /<br>OpenInference / Vercel AI SDK] -->|OTLP /v1/traces| W[writeSpans]
  W --> H[LLM hook<br>hook.ts]
  P[(llm_model_prices)] --> H
  H -->|extract, price, check, redact| LS[(llm_spans)]
  H --> LC[(llm_span_content)]
  H --> LT[(llm_traces<br>interactions)]
  H -->|scrubbed copy| S[(spans)]
  LS --> B[llm.baselines loop]
  B -->|model p95| H
  LS --> M[llm.metrics loop]
  M -->|ingestMetrics| MS[(metric store<br>llm.*)]
  E["POST /llm/evaluations"] --> EV[(llm_evaluations)]
  R[llm.retention loop] --> LS
  API["/api/v1/llm"] --> LS
  API --> LT
  API --> EV
```

The files in `telemetry/llm/`:

| File | Does |
| --- | --- |
| `hook.ts` | Called by `writeSpans` for every span batch. It picks out the LLM spans, applies the content settings to their APM copy and writes the LLM rows in the same transaction |
| `detect.ts`, `extract.ts`, `attrs.ts`, `names.ts` | Detection and normalization of the attribute conventions; model and provider names |
| `content.ts`, `scan.ts` | Message content: secret and PII scanning, redaction, size bounds, previews |
| `evals.ts`, `baselines.ts` | Built-in checks; per-model p95 baselines for the slow and expensive checks |
| `pricing.ts` | Prices, matching and cost |
| `evaluations.ts` | Custom evaluations |
| `queries.ts`, `search.ts`, `sql.ts` | API queries and the search language over the LLM tables |
| `metrics.ts`, `retention.ts`, `runtime.ts`, `settings.ts` | `llm.*` metrics, retention, background loops, settings |

## Data model

Times are `timestamptz`. Durations are `float8` milliseconds and costs are US dollars.

An **interaction** is a trace that contains LLM spans. A **call** is a model call, meaning a span of
kind `llm` or `embedding`. Only calls carry tokens and cost.

### `llm_spans`

One row per LLM-related span, with primary key `(trace_id, span_id)`. The `spans` table keeps the
APM copy of the same span.

| Column | Notes |
| --- | --- |
| `trace_id`, `span_id`, `parent_span_id` | Lowercase hex, as in `spans` |
| `service`, `ml_app`, `env` | `service` is the APM service. `ml_app` is the LLM application (see [ML app](#ml-app)) |
| `kind` | llm, embedding, retrieval, reranker, tool, agent, workflow, task, chain, guardrail or evaluator (see [Kinds](#kinds)) |
| `operation`, `name` | The operation as reported (`chat`, `embeddings`, `execute_tool`…), else derived from the kind. The name is the entity, agent or tool name, else the span name |
| `provider`, `request_model`, `response_model` | The models as reported. The provider is lowercased and mapped to the GenAI provider names: `OpenAI` and the Vercel AI SDK's `openai.chat` become `openai`, `vertex` becomes `gcp.vertex_ai`, `bedrock` becomes `aws.bedrock` and `az.ai.openai` becomes `azure.ai.openai` |
| `model` | Normalized response model, else request model. Used for pricing and grouping (see [Model names](#model-names)) |
| `input_tokens`, `output_tokens`, `total_tokens` | `input_tokens` includes cached input tokens |
| `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens` | When reported |
| `cost_usd`, `cost_source`, `price_id` | `cost_source` is `price` or `reported`. All three are null when no price is known |
| `start_time`, `duration_ms`, `ttft_ms` | `ttft_ms` is the time to first token of streamed responses |
| `status`, `error_type`, `error_message` | `ok` or `error`. The error type comes from the recorded exception, else `error.type` |
| `finish_reason` | The first finish reason, lowercase |
| `session_id`, `user_id`, `tool_name` | See [Attribute mapping](#attribute-mapping) |
| `template_id`, `template_name`, `template_version` | See [Prompt templates](#prompt-templates) |
| `input_preview`, `output_preview` | Up to 300 characters, after redaction. Null when content capture is off |
| `flags`, `checks` | Built-in check results: flag names (`text[]`) and a message and details per flag (`jsonb`) |
| `params` | Request parameters, and user metadata under `metadata` (see [Parameters and metadata](#parameters-and-metadata)) |
| `convention` | `otel`, `openllmetry` or `openinference` |
| `ingested_at` | Write time. The metrics loop reads spans by ingest time |

Indexes: `start_time`; `(ml_app, start_time)`; `(model, start_time)`; `(session_id, start_time)`
and `(template_id, start_time)` where those are set; `ingested_at`.

### `llm_span_content`

The bounded, redacted message content of a span, with primary key `(trace_id, span_id)`. There is no
row when content capture is off or the span had no content.

| Column | Notes |
| --- | --- |
| `input`, `output` | `LlmMessage[]` (`shared/llm.ts`): a role and parts. Parts are text, reasoning, tool calls, tool results, images, audio and files (as references) |
| `extra` | System instructions, tool definitions, retrieved documents, the retrieval query, the template text and its variables |
| `truncated` | The content was cut to the size limit |
| `start_time` | For retention |

### `llm_traces`

One row per interaction, with primary key `trace_id`. Each span batch maintains it in the same
transaction: counters are added, the time range is widened, and the root is replaced when an earlier
LLM span arrives.

| Column | Notes |
| --- | --- |
| `root_span_id`, `root_duration_ms`, `name`, `kind`, `status` | The root is the earliest LLM span of the trace. `status` is the root's status |
| `ml_app`, `service`, `env` | From the root |
| `start_time`, `end_time`, `duration_ms` | From the earliest start to the latest end over the trace's LLM spans |
| `span_count`, `llm_calls`, `error_count` | LLM spans, model calls and spans with an error |
| `input_tokens`, `output_tokens`, `total_tokens`, `cost_usd` | Sums over the model calls |
| `unpriced_calls` | Model calls that reported tokens but have no known price |
| `models`, `flags` | Every model and flag of the trace (`text[]`) |
| `session_id`, `user_id` | The first ones seen |
| `input_preview`, `input_span_id`, `input_at` | Input of the earliest span that has one |
| `output_preview`, `output_span_id`, `output_at` | Output of the latest-ending span that has one |
| `updated_at` | Last change |

Indexes: `start_time`; `(ml_app, start_time)`; `(session_id, start_time)` where a session is set.

### `llm_model_prices`

| Column | Notes |
| --- | --- |
| `provider` | `openai`, `anthropic`… An empty string matches any provider (the API shows it as null) |
| `pattern` | A model name or a glob with `*`. Unique per provider |
| `priority` | The higher one wins (−1000 to 1000, default 0) |
| `input_per_mtok`, `output_per_mtok` | USD per million tokens |
| `cached_input_per_mtok`, `cache_write_per_mtok` | Prices of cache reads and writes. Null means the input price |
| `is_default`, `notes` | Seeded defaults, see [Default prices](#default-prices) |
| `created_at`, `updated_at` | |

### `llm_evaluations`

Custom evaluations submitted through the API, unique per `(trace_id, span_id, label)`.

| Column | Notes |
| --- | --- |
| `label`, `metric_type` | `score`, `categorical` or `boolean` |
| `score_value`, `categorical_value`, `boolean_value` | The value, in the column of its type |
| `tags` | Up to 20 string tags |
| `source` | The ingest key or user that submitted it |
| `timestamp` | The latest timestamp wins for a span and label |

Indexes: `timestamp`; `(label, timestamp)`.

Settings are stored under the `llm.settings` key of the settings table. The other keys are
`llm.prices.seed` (the version of the seeded prices) and `llm.metrics.watermark`.

## Sending LLM traces

Instrumentation exports OTLP to the intake (`POST <base>/v1/traces`, protobuf or JSON) with an
ingest key as a bearer token. See [ingest.md](ingest.md) for keys and headers. The setup page
(`/llm/setup`, which is also the empty state of `/llm`) shows these snippets with the server's own
URLs and links to the ingest key page.

**OpenTelemetry GenAI** instrumentations (`opentelemetry-instrumentation-openai-v2` and any library
that emits `gen_ai.*` attributes) use the standard exporter settings:

```sh
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://opsvorn.example.com/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Bearer%20vgi_…
OTEL_SERVICE_NAME=support-api
OTEL_RESOURCE_ATTRIBUTES=ml_app=support-assistant,deployment.environment=production
OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true
```

**OpenLLMetry.** The Traceloop SDK appends `/v1/traces` to `TRACELOOP_BASE_URL` and sends
`TRACELOOP_API_KEY` as `Authorization: Bearer <key>` (checked in `traceloop/sdk/__init__.py`). It
also exports metrics and logs to `/v1/metrics` and `/v1/logs`, which the intake accepts too, so its
`gen_ai.client.*` metrics land in the metric store.

```sh
TRACELOOP_BASE_URL=https://opsvorn.example.com
TRACELOOP_API_KEY=vgi_…
TRACELOOP_TRACE_CONTENT=true
```

**OpenInference** instrumentors work with a regular OTLP/HTTP span exporter:

```python
provider = TracerProvider(resource=Resource.create({"service.name": "support-api", "ml_app": "support-assistant"}))
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(
    endpoint="https://opsvorn.example.com/v1/traces", headers={"Authorization": "Bearer vgi_…"})))
trace.set_tracer_provider(provider)
OpenAIInstrumentor().instrument(tracer_provider=provider)
```

Instrumentations decide whether prompts and responses are recorded. The OpenTelemetry GenAI ones
need `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`. Without content, Opsvorn still has
tokens, cost, latency, errors and the checks that don't need text.

## Recognizing LLM spans

### Detection

A span is an LLM span when its attributes contain any of `gen_ai.operation.name`,
`gen_ai.provider.name`, `gen_ai.system`, `gen_ai.request.model`, `gen_ai.response.model`,
`gen_ai.agent.name`, `gen_ai.tool.name`, `openinference.span.kind`, `llm.model_name`,
`llm.request.type`, `traceloop.span.kind` or `ai.toolCall.name`. A nested `gen_ai`, `openinference`
or `traceloop` object also counts, because JSON clients sometimes send nested objects.

This is a key lookup per span, so batches without LLM spans cost almost nothing (see
[Performance](#performance)). `isLlmAttributes` in `@shared/llm` is the same test, and the APM span
panel uses it.

### Kinds

The first rule that applies sets the kind:

1. `openinference.span.kind`: LLM, EMBEDDING, RETRIEVER (retrieval), RERANKER, TOOL, AGENT, CHAIN,
   GUARDRAIL, EVALUATOR, and PROMPT (task).
2. `gen_ai.operation.name`, then `llm.request.type`:

   | Operation | Kind |
   | --- | --- |
   | `chat`, `text_completion`, `completion`, `generate_content`, `responses` | llm |
   | `embeddings`, `embedding` | embedding |
   | `execute_tool` | tool |
   | `invoke_agent`, `create_agent` | agent |
   | `invoke_workflow` | workflow |
   | `retrieval`, `retrieve` | retrieval |
   | `rerank` | reranker |

3. `traceloop.span.kind`: workflow, task, agent, tool or llm.
4. `ai.toolCall.name` (Vercel AI SDK): tool.
5. A model name or token counts: llm.
6. `gen_ai.agent.name`: agent. `gen_ai.tool.name` or `tool.name`: tool.
7. Otherwise: task.

The **convention** is `openinference` when `openinference.span.kind` is set or the instrumentation
scope starts with `openinference.`. It is `openllmetry` when `traceloop.span.kind`,
`traceloop.entity.name`, `traceloop.workflow.name`, `llm.request.type`, or indexed
`gen_ai.prompt.N` / `gen_ai.completion.N` attributes are present. Otherwise it is `otel`.

### Attribute mapping

The first attribute found wins. The OpenTelemetry column also covers the older GenAI names.

| Field | OpenTelemetry GenAI | OpenLLMetry | OpenInference | Vercel AI SDK |
| --- | --- | --- | --- | --- |
| Provider | `gen_ai.provider.name`, `gen_ai.system` | `gen_ai.system` | `llm.provider`, `llm.system` | `ai.model.provider` |
| Model | `gen_ai.request.model`, `gen_ai.response.model` | same | `llm.model_name`, `embedding.model_name`, `reranker.model_name` | `ai.model.id`, `ai.response.model` |
| Tokens | `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` (`prompt_tokens`, `completion_tokens`) | `gen_ai.usage.prompt_tokens`, `gen_ai.usage.completion_tokens`, `llm.usage.*_tokens` | `llm.token_count.prompt`, `.completion`, `.total` | `ai.usage.inputTokens`, `ai.usage.outputTokens` (`promptTokens`, `completionTokens`) |
| Cache tokens | `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens` | `gen_ai.usage.cache_read_input_tokens`, `gen_ai.usage.cache_creation_input_tokens` | `llm.token_count.prompt_details.cache_read`, `.cache_write` | `ai.usage.cachedInputTokens` |
| Reasoning tokens | `gen_ai.usage.reasoning_tokens` | `llm.usage.reasoning_tokens` | `llm.token_count.completion_details.reasoning` | `ai.usage.reasoningTokens` |
| Reported cost | `gen_ai.usage.cost`, `gen_ai.usage.cost_usd` | | `llm.cost.total` | |
| Messages | `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`; the events `gen_ai.{system,user,assistant,tool}.message`, `gen_ai.choice` and `gen_ai.client.inference.operation.details` | `gen_ai.prompt.N.*`, `gen_ai.completion.N.*` (role, content, tool calls); `traceloop.entity.input`, `traceloop.entity.output` | `llm.input_messages.N.message.*`, `llm.output_messages.N.message.*`; `input.value`, `output.value` | `ai.prompt`, `ai.prompt.messages`, `ai.response.text`, `ai.response.object`, `ai.response.toolCalls` |
| Finish reason | `gen_ai.response.finish_reasons`, or per output message | per completion | per output message | `ai.response.finishReason` |
| Tool | `gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` | `traceloop.entity.name` with the entity input and output | `tool.name`, `input.value`, `output.value` | `ai.toolCall.name`, `.args`, `.result` |
| Documents | `gen_ai.retrieval.documents`, `gen_ai.retrieval.query.text` | entity output | `retrieval.documents.N.document.*`, `reranker.input_documents.N…`, `reranker.output_documents.N…`, `reranker.query` | |
| Session | `gen_ai.conversation.id` | `traceloop.association.properties.session_id`, `.conversation_id` | `session.id` | `ai.telemetry.metadata.sessionId` |
| User | `user.id`, `enduser.id`, `gen_ai.user.id` | `traceloop.association.properties.user_id` | `user.id` | `ai.telemetry.metadata.userId` |

`langfuse.session.id` and `langfuse.user.id` are read too, and a `session.id` resource attribute
applies to every span of the resource.

### ML app

The ML app groups spans into applications. It is the first of:

1. the `ml_app` (or `ml.app`) span attribute, then resource attribute;
2. `traceloop.workflow.name`;
3. the `openinference.project.name` resource attribute;
4. the APM service.

A span without an explicit ML app (1–3) takes the one of the outermost span in the same trace and
batch that has one. For example, a GenAI client span inside an OpenLLMetry workflow belongs to the
workflow's app.

### Content

The input and output of a model call come from the first source that has them, in the order of the
Messages row above. When the only source is `input.value` / `output.value` or an OpenLLMetry entity
input/output, a JSON value with a `messages` array (an OpenAI-style request) is decoded into
messages. OpenLLMetry's JSON-quoted strings and single-argument `{"args": [...]}` wrappers are
unwrapped, and any other value becomes one message. The system instructions are added in front of
the input when the messages don't already have a system message.

The output is distinguished in three states:

- **Messages:** the normal case.
- **Recorded but empty (`[]`):** the instrumentation recorded an output slot but no text, for
  example a `gen_ai.completion.0.finish_reason` without content. Instrumentations skip empty text,
  so this means the model answered with nothing. It raises the `empty_response` flag.
- **Not captured (null):** content capture was off in the instrumentation.

Tool spans store the call (arguments) as input and the result as output. Retrieval and rerank spans
store the query and the documents (id, score, content and metadata).

### Parameters and metadata

`params` holds the request parameters:

- `gen_ai.request.*`, except the model;
- the `llm.invocation_parameters` JSON and the Vercel AI SDK's `ai.settings.*`;
- `response_format`, `output_type`, `service_tier`, `stream`, `top_k`, `frequency_penalty`,
  `presence_penalty`, `response_id`, `agent`, `agent_id`, `tool_call_id`, `tool_description` and
  `data_source`, from their convention-specific attributes.

`params.metadata` holds user metadata, up to 30 keys:

- OpenLLMetry association properties (`traceloop.association.properties.*`);
- the Vercel AI SDK's `ai.telemetry.metadata.*`;
- the OpenInference `metadata` JSON.

Session and user ids are left out of the metadata because they already fill `session_id` and
`user_id`.

Both are searchable: `temperature:>0.5`, `metadata.plan:pro`.

### Prompt templates

Templates apply to model calls (kind `llm`). A call's template is named by `traceloop.prompt.key`,
`gen_ai.prompt.name`, `llm.prompt_template.name` or `prompt.name`. Its version comes from the
matching `version` attribute, and its text from `traceloop.prompt.template` or
`llm.prompt_template.template`. A call with neither a template name nor a template text falls back
to its system message, and is labelled with the start of it.

The template id is the first 12 hex characters of `sha1(name, version, fingerprint)`. The
fingerprint is the template text (or system message), cut to 500 characters, with digits replaced
by `#` and whitespace collapsed. As a result:

- the same template with different variables groups together;
- a new version or a changed system prompt is a new template, so the Templates page shows the change
  in cost and latency side by side.

Template variables (`llm.prompt_template.variables`, `traceloop.prompt.template_variables`) are
stored with the content.

### Model names

Models are lowercased and normalized:

- Path prefixes are dropped (`openai/gpt-4o`, `models/gemini-2.5-pro`).
- Bedrock region and vendor prefixes are dropped (`us.anthropic.claude-…`), as are the `-v1:0`
  version suffix and the Vertex `@20240620` suffix.

The request and response models stay as reported.

### Time to first token, JSON mode and errors

- **Time to first token** comes from `ai.response.msToFirstChunk`, `ai.stream.msToFirstChunk` or
  `llm.time_to_first_token_ms` (milliseconds). It also comes from
  `gen_ai.response.time_to_first_chunk`, `gen_ai.server.time_to_first_token` or
  `llm.response.time_to_first_token` (seconds). Otherwise it is the time of the first event named
  like "first token" or "first chunk", or of the first `llm.content.completion.chunk` event.
- **JSON mode** is assumed for any of these:
  - `gen_ai.output.type=json`;
  - a `response_format`, `response_mime_type` or `generation_config` that mentions `json_object`,
    `json_schema` or `application/json`;
  - Vercel `generateObject` / `streamObject`.
- **Error type** is the type of the exception recorded on the span, else `error.type`, else `error`.

## Content capture and redaction

The settings live at `/llm/settings` (`GET`/`PUT /api/v1/llm/settings`; changing them needs the
admin role). They are cached for 30 s per server and apply to spans ingested afterwards.

| Setting | Default | Effect |
| --- | --- | --- |
| `captureContent` | on | Off: no content is stored. That covers `llm_span_content`, previews, check excerpts and the content attributes and events of the APM copy. Template names, which can come from the system prompt, become `Prompt <id>`. The checks still run on the content at ingest |
| `maxContentBytes` | 32,768 | Stored text per span, counted in characters (1,024–262,144). Above it, the longest texts are cut first and the span is marked `truncated` |
| `redactionMode` | `redact_secrets` | `flag` stores content as received. `redact_secrets` replaces API keys, tokens and private keys with `[REDACTED:<kind>]`. `redact_all` also replaces PII |
| `disabledChecks` | none | Built-in checks to skip |
| `expensiveUsd` | none | A cost above which a call is flagged expensive, in addition to the per-model baseline |

Each text is scanned up to 512 characters past the size limit, before it is cut. Secrets are looked
for in every text. PII is only counted in new input (after the last assistant turn), the output and
retrieved documents: earlier turns were counted when they were new, and system prompts are written by
the developer.

- **Secrets:** Anthropic, OpenAI, AWS (access and secret keys), GitHub, Slack, Google API and Stripe
  keys; private keys; JWTs; Opsvorn keys; and labelled credentials such as `api_key=…`,
  `password: …` or `Bearer …`.
- **PII:**
  - card numbers (Luhn-checked, with known issuer prefixes);
  - US SSNs;
  - IBANs (checksum-verified);
  - phone numbers (North American and international formats);
  - email addresses.

Other bounds: a conversation over 100 messages keeps the first 2 and the last 98, with an "N messages
omitted" marker in between. Up to 50 documents (with metadata cut to 1 KB), 50 template variables and
8 KB of tool definitions are kept.

The same settings apply to the APM copy of an LLM span, so prompts can't leak through the trace view
or error tracking:

- With capture off, content attributes and content events are removed.
- Secrets are masked in every attribute and event, the status message, and exception messages and
  stacks. In `redact_all` mode, PII is masked in content attributes and events too.
- Session and user id attributes are never rewritten.

## Cost

### Matching

Prices are matched case-insensitively against the normalized model:

- A pattern without `*` matches the exact model or a dated snapshot of it. `gpt-4o` matches
  `gpt-4o-2024-08-06` but not `gpt-4o-mini`. Snapshot suffixes are dates, `-vN`, `-latest`,
  `-preview` and `-exp`.
- `*` is a wildcard.

When several prices match, the winner is decided by, in order:

1. the higher priority;
2. a provider-specific price over an any-provider one;
3. exact over snapshot over wildcard;
4. the longer pattern;
5. custom over default;
6. the newest.

`POST /api/v1/llm/prices/match` (the price tester on the Models page) shows which price a model
gets.

### Precedence and formula

1. A **custom price** (one you created or edited) wins.
2. Otherwise a **cost reported** by the instrumentation is used (`gen_ai.usage.cost`,
   `llm.cost.total`).
3. Otherwise a **default price** applies.
4. Otherwise the call has **no price**: the cost is null, never guessed. The UI shows "no price",
   and the interaction counts the call in `unpriced_calls`.

```text
cost = ( (input − cache reads − cache writes) × input price
       + cache reads  × cached input price (or the input price)
       + cache writes × cache write price (or the input price)
       + output       × output price ) / 1,000,000
```

Input tokens normally include cached tokens (OpenAI and the GenAI conventions). Anthropic-style
reports exclude them, which shows when the cache counts exceed the input count; the cached tokens
are then added to the input. The total is the reported total, raised to input + output when it is
lower, so it never leaves out those cached tokens. Reasoning tokens are part of the output tokens.

### Default prices

53 editable defaults are seeded once:

- OpenAI: the GPT-5, 4.1 and 4o families, the o-series and the embedding models;
- Anthropic: cache writes at the 5-minute rate;
- Google Gemini, Mistral, DeepSeek, xAI and Cohere;
- Llama, Qwen and other open models at Together AI list prices.

Each default is noted "editable default — verify against provider pricing", and the Models page
labels them the same way. Editing a default turns it into a custom price. **Restore defaults**
re-inserts deleted defaults and resets edited ones, and keeps other custom prices.

**Price changes apply to spans ingested afterwards.** Stored costs, metrics and interaction totals
are not recomputed.

## Built-in checks

Checks run at ingest on every LLM span. A span's flags roll up into its interaction's `flags`. Each
flag stores a message and details (finish reason, excerpt, ratio to the p95…). Excerpts are only kept
when content capture is on.

| Flag | Rule |
| --- | --- |
| `error` | The span ended with an error status (any kind). Rate limits, timeouts and provider errors keep their error type |
| `empty_response` | A successful model call whose recorded output has no text and no tool call. When the output wasn't captured, a call with 0 output tokens |
| `refusal` | The finish reason is `content_filter`, `refusal`, `safety`, `blocked`, `recitation`, `prohibited_content`, `spii`, `blocklist` or `image_safety`. Also when the first 500 characters of the answer refuse ("I'm sorry, but I can't help with…", "As an AI, I cannot…") |
| `truncated` | The finish reason is `length`, `max_tokens`, `max_output_tokens`, `token_limit` or `model_length` |
| `tool_error` | A tool span failed, or a tool result passed back to the model reports an error (`is_error`, or JSON with `error`, `success: false`, `ok: false` or `status: "error"`) |
| `invalid_json` | JSON mode was requested and the answer doesn't parse. An answer wrapped in a Markdown code fence is called out |
| `slow` | A model call that took more than 1.5× its model's p95 latency and at least 250 ms |
| `expensive` | A model call that cost more than `expensiveUsd` or more than 2× its model's p95 cost. Unpriced calls compare tokens with 2× the model's p95 tokens |
| `prompt_injection` | Untrusted input contains instructions aimed at overriding the system prompt: ignore previous instructions, reveal the system prompt, change the assistant's role, known jailbreaks, drop restrictions, chat-template control tokens (`<|im_start|>`, `[INST]`), injected "new instructions" |
| `pii` | PII in new input, the output or retrieved documents (see [Content capture and redaction](#content-capture-and-redaction)) |
| `secret` | Secrets anywhere in the content. They are redacted before storage unless the mode is `flag` |

Notes:

- **Untrusted input** for `prompt_injection` means the user and tool messages after the last
  assistant turn, tool results, and retrieved documents. System prompts and earlier turns are never
  checked.
- **Baselines.** `slow` and `expensive` compare with the p95 duration, cost and tokens of the
  model's successful calls over the last 24 hours. They need at least 20 calls, and the baselines are
  refreshed every 5 minutes.

## Custom evaluations

`POST /api/v1/llm/evaluations` stores evaluations produced elsewhere, such as LLM-as-a-judge scores,
human review or eval pipelines. They are shown next to the built-in checks on the interaction, the
span and the Overview page.

```sh
curl -X POST https://opsvorn.example.com/api/v1/llm/evaluations \
  -H "Authorization: Bearer $OPSVORN_INGEST_KEY" -H 'content-type: application/json' \
  -d '{"evaluations": [{"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "00f067aa0ba902b7",
       "label": "faithfulness", "metricType": "score", "value": 0.82, "tags": {"judge": "gpt-4o"}}]}'
```

- **Authentication:** an ingest key, a user API key or a session.
- **Body:** one evaluation, or `{evaluations: [...]}` with up to 1000.
- **`metricType`:** `score` takes a number, `categorical` a non-empty string (up to 200 characters)
  and `boolean` true or false.
- **Other fields:**
  - `label`: 1–100 characters;
  - `tags`: up to 20 key-value pairs of strings;
  - `timestamp`: optional epoch milliseconds, within the last 400 days and at most an hour ahead
    (default: now).
- **Updates:** the latest timestamp wins for a span and label, so a re-run replaces the earlier value.
- **Response:** `{accepted, matched}`. `matched` counts evaluations whose span was already stored.
  Evaluations may arrive before their spans.

## Metrics, monitors and budgets

The `llm.metrics` loop turns model calls into metrics:

| Metric | Type | Unit |
| --- | --- | --- |
| `llm.requests` | count | request |
| `llm.errors` | count | error |
| `llm.tokens.input`, `llm.tokens.output` | count | token |
| `llm.cost` | count | USD |
| `llm.duration` | distribution | millisecond |

- **Tags:** `ml_app`, `service`, `env`, `provider`, `model` and `operation`. To bound cardinality, a
  run keeps the 200 busiest models and tags the rest `model:other`.
- **Timestamps:** each point is stamped with the minute the call started.
- **Which spans:** the loop reads spans by ingest time, past a watermark and 20 s behind the newest
  writes, so each span is counted once. Calls that started more than 24 hours before they were
  ingested are skipped.

These are ordinary metrics: they work in the metric explorer, dashboards and metric monitors, and
values in `USD` are shown as dollars ("$0.16"). **Dashboards → New dashboard → LLM apps** builds a
dashboard of spend, calls, errors, tokens and latency by app and model from them. For example:

| Goal | Query |
| --- | --- |
| Page when an hour of spend exceeds $50 | `sum:llm.cost{*}.rollup(sum, 3600)` with threshold `> 50` |
| Daily spend per app (a budget dashboard) | `sum:llm.cost{*} by {ml_app}.rollup(sum, 86400)` |
| Error rate of one app, in % | `sum:llm.errors{ml_app:support-assistant}.as_count() / sum:llm.requests{ml_app:support-assistant}.as_count() * 100` |
| p95 latency per model | `p95:llm.duration{env:production} by {model}` |
| Hourly output tokens of gpt-4o (all its snapshots) | `sum:llm.tokens.output{model:gpt-4o-2024*}.rollup(sum, 3600)` |

The `model` tag holds the normalized model the provider reported, which is usually a dated
snapshot such as `gpt-4o-2024-08-06`, so match the snapshots with a wildcard. `gpt-4o*` would also
match `gpt-4o-mini`.

## Searching

The explorer, sessions list and API take a `query` in the shared search language described in
[logs.md → Searching logs](logs.md#searching-logs). It supports `field:value`, `OR`, `-` / `NOT`,
parentheses, wildcards, comparisons, ranges, `field:*` and free text.

Searches run in one of three **scopes**:

- **`interactions`** (the default) searches `llm_traces`. Fields that interactions don't have match
  interactions that contain a matching span. For example, `tool:lookup_order` finds interactions
  that called that tool.
- **`calls`** searches model calls.
- **`spans`** searches every LLM span.

| Field | Matches |
| --- | --- |
| `ml_app` (`app`), `service`, `env`, `name`, `kind`, `status` | Both scopes |
| `session` (`session_id`), `user` (`user_id`), `trace_id` | Both scopes |
| `duration`, `tokens` (`total_tokens`), `input_tokens`, `output_tokens`, `cost` (`cost_usd`) | Both scopes. Durations take units (`duration:>5s`) |
| `flag` (`flags`) | Flag names: `flag:pii`, `-flag:error` |
| `model` (`models`) | The model. For an interaction, any of its models |
| `calls` (`llm_calls`), `errors` (`error_count`), `spans` (`span_count`), `unpriced` | Interaction counters |
| `operation`, `provider`, `request_model`, `response_model`, `finish_reason`, `error_type` | Span fields |
| `template` (`template_name`), `template_id`, `template_version`, `tool` (`tool_name`) | Span fields |
| `ttft`, `cache_read_tokens`, `reasoning_tokens`, `convention`, `cost_source`, `span_id`, `parent_id` | Span fields |
| `timestamp` | Start time |
| Any other name | A request parameter or metadata key: `temperature:>0.5`, `max_tokens:400`, `metadata.plan:pro` |

More details:

- **`@` prefix.** Field names also take the `@` prefix used by the APM and log search, so
  `@duration:>2s` and `@ml_app:support-assistant` work. Other `@` names are parameter lookups.
- **Free text** is a case-insensitive substring match over the name, the input and output previews
  and the error message. For interactions it also covers the text of their spans. A preview holds up
  to 300 characters, for a model call of the last user message and of the answer, so other text in
  long prompts isn't found.
- **Filters.** The app and environment pickers send `filters` (`mlApp`, `env`, `service`,
  `provider`, `model`), which apply on top of the query.

Examples:

```text
flag:pii -flag:secret
model:gpt-4o* cost:>0.01
kind:tool status:error tool:crm_lookup
session:sess-42
metadata.channel:chat status:error
"refund policy"
```

## HTTP API

All routes are under `/api/v1/llm`.

- Reads need the `viewer` role. Prices and settings need `admin`, and changes are audited.
- Times are epoch milliseconds. `to` defaults to now and `from` to one day earlier. Ranges over 400
  days are shortened, keeping their end.
- Search bodies take `{from, to, query, filters, scope, sort: {field, dir}, limit ≤ 200,
  offset ≤ 10,000}`.

| Method and path | Parameters | Returns |
| --- | --- | --- |
| `POST /overview` | `{from, to, query, filters}` | `totals` (interactions, calls, errors, error rate, input, output, cache-read and total tokens, cost, unpriced calls, p50/p95 latency, median time to first token, sessions, users, flagged interactions) and `previous` (the same for the window before). `series` of calls, errors, tokens, cost and p50/p95 latency, plus calls and cost by model and cost by app. `topModels`, `topApps`, `topTemplates`, flag counts, the latest flagged spans and a summary per evaluation label |
| `POST /spans/search` | Search body. Sort fields: `start`, `duration`, `cost`, `tokens`; `calls`, `errors`, `spans` for interactions; `input_tokens`, `output_tokens`, `ttft` for spans | `{scope, rows, total, summary: {costUsd, totalTokens, errors, p95DurationMs}}` |
| `POST /spans/facets` | Search body | The top 25 values per facet over the newest 50,000 matches |
| `GET /spans/:traceId/:spanId` | | `{span (with checks and params), content, evaluations}` |
| `GET /traces/:traceId` | 32 hex characters (16-character ids are left-padded) | `{trace, spans (depth-first, at most 2000), content (of the first 40 spans), evaluations, apmSpans}` |
| `POST /sessions/search` | Search body over interactions. Sort fields: `end` (default), `start`, `cost`, `interactions`, `tokens`, `errors` | `{rows, total}`: per session the app, user, interactions, calls, errors, tokens, cost, time range, flags, models and first input |
| `GET /sessions/:sessionId` | | `{session, turns, evaluations}`: the latest 500 interactions of the session, with the full input and output text of the latest 100 |
| `POST /templates` | `{from, to, query, filters}` | `{step, templates}`: per template the name, version, app, calls, errors, average input and output tokens, cost and cost per call, p95 latency, models, first and last call and a cost series |
| `POST /models` | `{from, to, query, filters}` | `{step, models}`: per model the provider, calls, errors, tokens, cost and cost per call, unpriced calls, p50/p95 latency, median time to first token, matched price and series of calls and cost |
| `GET /setup` | | `{hasData, spans24h, otlpTracesUrl, baseUrl}` |
| `GET /prices` | | `{prices}` |
| `POST /prices/match` | `{model, provider?}` | `{model, normalized, price}` |
| `POST /prices` | A price (`provider?`, `pattern`, `priority?`, per-Mtok prices, `notes?`) | `201` and the price, `409` for a duplicate |
| `PUT /prices/:id`, `DELETE /prices/:id` | | The price, or `204` |
| `POST /prices/restore-defaults` | | `{restored}` |
| `GET /settings`, `PUT /settings` | Partial settings | The settings |
| `POST /evaluations` | See [Custom evaluations](#custom-evaluations) | `{accepted, matched}` |

## UI

`/llm` is in the Observe section of the navigation. Every page keeps its view in the URL:

- the time range (`t=1d`, or `from` and `to`);
- the app and environment (`app`, `env`);
- the query (`q`), scope, sort and page.

| Page | Shows |
| --- | --- |
| Overview (`/llm`) | KPI tiles with deltas against the previous window. Charts of calls by model, tokens, cost (by model or app), latency and errors. Check counts, models, ML apps, prompt templates, evaluation summaries and recently flagged spans. Without data, the setup guide |
| Interactions (`/llm/interactions`) | Search with facets in three scopes, with previews, models, tokens, cost, latency, status and flags, and a summary of all matches |
| Interaction (`/llm/interactions/<traceId>?span=<spanId>`) | The step tree (agent → tool → LLM → retrieval) with per-step tokens, cost and latency. The selected step has a conversation viewer: system, user, assistant and tool messages, tool calls and JSON pretty-printed, retrieved documents. Also its parameters and metadata, checks and evaluations, and "View in APM" |
| Sessions (`/llm/sessions`, `/llm/sessions/<id>`) | Sessions with app, user, turns, length, tokens, cost, errors and checks. The detail shows the conversation turn by turn |
| Templates (`/llm/templates`) | Templates by fingerprint and version, with calls, cost per call, latency, error rate and flags |
| Models (`/llm/models`) | Usage and cost per model, and the price list: create, edit, delete, restore defaults and the price tester |
| Settings (`/llm/settings`) | Content capture, size limit, redaction mode, checks and the expensive threshold |
| Setup (`/llm/setup`) | Copy-paste setup for the three conventions and the live span count |

**APM integration.** In the APM trace view, an LLM span gets an LLM tab in the span panel. The tab
shows model, tokens, cost, flags and messages, with an "Open interaction" link
(`/llm/interactions/<traceId>?span=<spanId>`). Traces with LLM spans get an "LLM interaction"
button. In the other direction, the interaction view links to `/apm/traces/<traceId>?span=<spanId>`
while the APM spans are still stored.

## Dev data

```sh
pnpm build
PORT=4002 pnpm --filter @opsvorn/server exec tsx scripts/dev-llm.ts
```

This starts Opsvorn in memory and sends six hours of history through the real OTLP intake, then a new
interaction about every 10 s. It simulates four apps:

- **support-assistant:** a RAG agent in the GenAI conventions, with multi-turn sessions. A new
  answer template about two hours ago makes answers longer, so cost per request jumps.
- **ticket-triage:** an OpenLLMetry workflow with JSON classification (one model is an unpriced
  fine-tune), PII and leaked keys in tickets, and association metadata.
- **docs-indexer:** an embeddings job with a burst of 429 rate-limit errors.
- **sales-copilot:** an OpenInference agent with a CRM tool, a guardrail, prompt caching and
  reported cost.

It also sends custom evaluations and emits the `llm.*` metrics. Options:

- `LLM_HOURS`: hours of history (default 6, at most 23);
- `LLM_LIVE=0`: no live traffic;
- `LLM_SEED`: seed of the traffic generator (default 7).

Sign in as `dev@example.com` / `opsvorn-dev-pass`.

## Retention and background jobs

LLM data is kept for `llmDays` from the telemetry retention settings: 30 days by default, 1–400, set
on the data sources Retention page. Spans, content and interactions expire by their time (an
interaction by its end), and evaluations by their timestamp. The `llm.*` metrics follow the metric
retention.

| Job | Runs | Every | Does |
| --- | --- | --- | --- |
| `llm.metrics` | Leader | 60 s (first after 20 s) | Emits `llm.*` metrics for newly ingested model calls, in 1-hour windows within a 10 s budget per run |
| `llm.baselines` | Every server | 5 min (first after 5 s) | Refreshes the per-model p95 baselines used by `slow` and `expensive` |
| `llm.retention` | Leader | 1 h (first after 90 s) | Deletes expired rows in batches of 5000, at most 200 batches per table and run |

## Performance

Measured on PGlite in memory, on a MacBook Pro (Apple M1 Pro, 16 GB, Node 20) with a warm cache.
The data was 23 hours of the dev generator (`LLM_HOURS=23`): 7,700 interactions in 2,900 sessions,
44,000 LLM spans (17,000 of them model calls) among 55,600 spans, and 9,200 evaluations. Seeding
it through `/v1/traces` and the evaluations API took 28 s, about 2,000 spans/s end to end.

**Ingest.** `test/llm-throughput.test.ts` times `writeSpans` with and without the hook on 200-span
batches (medians of 15 interleaved runs) and logs the numbers:

- Batches without LLM spans: +1–3 %. The hook's detection scan alone takes about 0.1 ms per batch
  (+0.3 %).
- Batches where 10 % of the spans are model calls: +36–49 %, about 0.3 ms per LLM span. That pays
  for normalization, content processing and scanning, pricing, and the `llm_spans`,
  `llm_span_content` and `llm_traces` writes.

**Queries** over 24 hours (medians of 5 warm runs):

| Request | Warm |
| --- | --- |
| `POST /overview` | 300 ms |
| `POST /spans/search`, newest 50: interactions / calls / spans | 32 / 69 / 120 ms |
| `POST /spans/search` interactions by interaction fields (`model:gpt-4o* cost:>0.01`, `flag:pii -flag:secret`, `duration:>5s`) | 8–12 ms |
| `POST /spans/search` interactions by span fields (`tool:lookup_order`, `metadata.channel:chat`) | 42–46 ms |
| `POST /spans/search` calls by field | 31–50 ms |
| `POST /spans/search` free text `"refund"`: interactions / calls | 360 / 150 ms |
| `POST /spans/facets`: interactions / calls / spans | 32 / 99 / 229 ms |
| `POST /sessions/search` | 32 ms |
| `GET /sessions/:id`, `GET /traces/:traceId`, `GET /spans/:traceId/:spanId` | 2–4 ms |
| `POST /templates`, `POST /models` | 75 / 73 ms |
| The `llm.*` metric queries in [Metrics, monitors and budgets](#metrics-monitors-and-budgets) | 2–11 ms; 92 ms for `p95:llm.duration{…} by {model}` |

Free text is a substring scan of the previews (and, for interactions, of their spans), so its cost
grows with the range.

## Limits and known gaps

- **Sampling.** APM sampling weights are ignored. Counts, tokens and cost cover the spans that
  arrived, so sampled LLM traffic is undercounted.
- **Nested model spans.** An instrumentation that wraps a provider client span in another model span
  (both with tokens) counts the tokens and cost twice.
- **Search** covers names, previews and error messages, not the full stored content.
- **Heuristics.** Prompt-injection and refusal detection are phrase-based. Cache token handling infers
  the Anthropic reporting style from the counts.
- **Default prices** are list prices at the time of writing. Verify them, and add custom prices for
  negotiated rates or fine-tunes.
- **Vercel AI SDK.** Its outer `ai.generateText` / `ai.streamText` spans carry no `gen_ai.*`
  attributes and stay APM-only. The inner `doGenerate` / `doStream` calls are recognized.
- **ML app inheritance** only works within one span batch.
- **Metrics.** The 20 s lag assumes a write transaction doesn't run longer than that. Emission is
  at-least-once if the server stops between writing points and saving the watermark. Price changes
  don't rewrite emitted costs.
- **Interaction view.** It lists up to 2000 spans and inlines the content of the first 40; the rest is
  fetched per span. Session details show up to 500 turns.
- **OpenInference tags.** `tag.tags` isn't extracted; `metadata` is.
- **Edits.** Price and settings changes don't apply to stored spans.
