import { defineTile } from '../../build';
import { traceloopGuide } from './_genai';

export default defineTile({
  id: 'anthropic',
  name: 'Anthropic',
  category: 'llm',
  link: '/llm/setup',
  description: 'Trace Claude calls in LLM Observability: messages, tool use, token usage and cost, latency and errors per model and app.',
  overview: `OpenLLMetry instruments the Anthropic SDK and exports standard OpenTelemetry GenAI spans to Opsvorn: each messages call records the model, input and output tokens, estimated cost, latency, tool use and errors. Calls group into traces and sessions in LLM Observability, with evaluations on the recorded content.`,
  logo: { monogram: 'An', color: '#CC785C' },
  keywords: ['anthropic', 'claude', 'llm', 'genai', 'tokens', 'cost', 'prompts'],
  links: [{ label: 'OpenLLMetry', url: 'https://github.com/traceloop/openllmetry' }],
  sources: [
    traceloopGuide({
      library: 'Anthropic',
      install: 'anthropic',
      example: `from anthropic import Anthropic
from traceloop.sdk import Traceloop

Traceloop.init(app_name="support-assistant")

client = Anthropic()
message = client.messages.create(
    model="claude-sonnet-4-5",
    max_tokens=512,
    messages=[{"role": "user", "content": "Summarise this ticket"}],
)`,
    }),
  ],
});
