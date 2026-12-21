import type { PackDefInput } from '../../model';

type SourceIn = NonNullable<PackDefInput['sources']>[number];

/** Standard OTLP/HTTP exporter settings for GenAI instrumentations, matching the LLM setup page. */
export const GENAI_ENV = `OTEL_EXPORTER_OTLP_ENDPOINT={{baseUrl}}
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20{{ingestKey}}
OTEL_SERVICE_NAME=support-api
OTEL_RESOURCE_ATTRIBUTES=ml_app=support-assistant,deployment.environment=production
OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`;

/** Traceloop's OpenLLMetry SDK: it appends /v1/traces to the base URL and sends the key as a bearer token. */
export const TRACELOOP_ENV = `TRACELOOP_BASE_URL={{baseUrl}}
TRACELOOP_API_KEY={{ingestKey}}
TRACELOOP_TRACE_CONTENT=true`;

/** OpenTelemetry GenAI auto-instrumentation for a Python client library. */
export function genaiGuide(o: { library: string; packages: string; note?: string }): SourceIn {
  return {
    kind: 'sdk',
    title: `OpenTelemetry GenAI (${o.library})`,
    steps: [
      {
        title: 'Install the instrumentation',
        body: o.note ?? `The instrumentation records each ${o.library} call as a gen_ai span with the model, token usage, latency and errors.`,
        snippet: { language: 'bash', code: `pip install opentelemetry-distro opentelemetry-exporter-otlp-proto-http ${o.packages}` },
      },
      {
        title: 'Point the exporter at Opsvorn',
        body: 'ml_app groups the calls into an LLM application in Opsvorn. Message content is recorded only when content capture is on.',
        snippet: { language: 'bash', code: GENAI_ENV },
      },
      { title: 'Run the application with auto-instrumentation', snippet: { language: 'bash', code: 'opentelemetry-instrument python app.py' } },
    ],
  };
}

/** OpenLLMetry (the Traceloop SDK), which instruments the major LLM clients and frameworks at once. */
export function traceloopGuide(o: { library: string; install: string; example: string }): SourceIn {
  return {
    kind: 'sdk',
    title: `OpenLLMetry (${o.library})`,
    steps: [
      { title: 'Install the SDK', snippet: { language: 'bash', code: `pip install traceloop-sdk ${o.install}` } },
      { title: 'Point it at Opsvorn', body: 'The workflow name becomes the ML app unless you set ml_app.', snippet: { language: 'bash', code: TRACELOOP_ENV } },
      { title: 'Initialise it before the first call', snippet: { language: 'python', code: o.example } },
    ],
  };
}
