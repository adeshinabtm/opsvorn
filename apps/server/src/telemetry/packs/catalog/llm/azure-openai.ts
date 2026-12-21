import { defineTile } from '../../build';
import { genaiGuide } from './_genai';

export default defineTile({
  id: 'azure-openai',
  name: 'Azure OpenAI',
  category: 'llm',
  link: '/llm/setup',
  description: 'Trace Azure OpenAI deployments in LLM Observability: prompts, completions, token usage, cost, latency and errors per deployment and app.',
  overview: `Applications call Azure OpenAI through the openai library's AzureOpenAI client, so the same OpenTelemetry GenAI instrumentation covers them: every call becomes a gen_ai span with the deployment, token usage, latency and errors, shown in LLM Observability next to the traces of the service that made it.

For the Azure OpenAI resource itself (provisioned throughput, throttling, quota), install the Microsoft Azure packs.`,
  logo: { monogram: 'AO', color: '#0078D4' },
  keywords: ['azure openai', 'azure', 'openai', 'gpt', 'llm', 'genai', 'tokens', 'cost'],
  links: [{ label: 'OpenTelemetry OpenAI instrumentation', url: 'https://pypi.org/project/opentelemetry-instrumentation-openai-v2/' }],
  sources: [
    genaiGuide({
      library: 'Azure OpenAI',
      packages: 'opentelemetry-instrumentation-openai-v2',
      note: 'The openai-v2 instrumentation patches the openai library, including its AzureOpenAI client: each call becomes a gen_ai span with the deployment, token usage, latency and errors.',
    }),
  ],
});
