import { defineTile } from '../../build';
import { genaiGuide } from './_genai';

export default defineTile({
  id: 'gemini',
  name: 'Gemini and Vertex AI',
  category: 'llm',
  link: '/llm/setup',
  description: 'Trace Gemini calls from the Google Gen AI SDK or the Vertex AI SDK in LLM Observability: prompts, token usage, cost, latency and errors.',
  overview: `The OpenTelemetry project maintains GenAI instrumentations for both Google SDKs: google-genai (the Gemini API and Vertex AI through one client) and the older vertexai SDK. Each generate call becomes a gen_ai span with the model, token usage, latency and errors, shown in LLM Observability next to the service that made it.`,
  logo: { monogram: 'Ge', color: '#1A73E8' },
  keywords: ['gemini', 'google', 'vertex ai', 'google genai', 'gcp', 'llm', 'genai', 'tokens'],
  links: [{ label: 'OpenTelemetry GenAI instrumentations', url: 'https://github.com/open-telemetry/opentelemetry-python-contrib/tree/main/instrumentation-genai' }],
  sources: [
    genaiGuide({ library: 'Google Gen AI SDK', packages: 'opentelemetry-instrumentation-google-genai' }),
    genaiGuide({ library: 'Vertex AI SDK', packages: 'opentelemetry-instrumentation-vertexai' }),
  ],
});
