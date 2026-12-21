import { defineTile } from '../../build';
import { genaiGuide, traceloopGuide } from './_genai';

export default defineTile({
  id: 'openai',
  name: 'OpenAI',
  category: 'llm',
  link: '/llm/setup',
  description: 'Trace every OpenAI call in LLM Observability: prompts and completions, token usage and cost, latency, errors and evaluations per model and app.',
  overview: `Opsvorn's LLM Observability reads OpenTelemetry GenAI spans, so OpenAI calls need no proprietary SDK. Each chat completion, embedding or tool call becomes a span with the model, input and output tokens, estimated cost, latency and errors; conversations group into sessions, and quality and safety evaluations run on the recorded content.

Use the official OpenTelemetry instrumentation, or OpenLLMetry, which also instruments frameworks such as LangChain and LlamaIndex. Token usage and latency are ready for monitors like any other metric.`,
  logo: { monogram: 'AI', color: '#10A37F' },
  keywords: ['openai', 'gpt', 'chatgpt', 'llm', 'genai', 'tokens', 'cost', 'prompts'],
  links: [{ label: 'OpenTelemetry OpenAI instrumentation', url: 'https://pypi.org/project/opentelemetry-instrumentation-openai-v2/' }],
  sources: [
    genaiGuide({ library: 'OpenAI', packages: 'opentelemetry-instrumentation-openai-v2' }),
    traceloopGuide({
      library: 'OpenAI',
      install: 'openai',
      example: `from openai import OpenAI
from traceloop.sdk import Traceloop

Traceloop.init(app_name="support-assistant")

client = OpenAI()
reply = client.chat.completions.create(
    model="gpt-4o-mini",
    messages=[{"role": "user", "content": "Summarise this ticket"}],
)`,
    }),
  ],
});
