import { defineTile } from '../../build';
import { traceloopGuide } from './_genai';

export default defineTile({
  id: 'langchain',
  name: 'LangChain',
  category: 'llm',
  link: '/llm/setup',
  description: 'Trace LangChain and LangGraph chains, agents, tools and retrievers in LLM Observability, with every underlying model call, token count and error.',
  overview: `Agent frameworks hide many model calls behind one request. Instrumented with OpenInference or OpenLLMetry, a LangChain or LangGraph run becomes a trace: the chain or agent at the top, then each LLM call, tool, retriever and embedding below it, with token usage, cost and latency per step. LLM Observability shows the whole tree, so a slow or failing step is one click away.`,
  logo: { monogram: 'LC', color: '#1C3C3C' },
  keywords: ['langchain', 'langgraph', 'agents', 'rag', 'llm', 'genai', 'openinference', 'chains'],
  links: [{ label: 'OpenInference LangChain instrumentation', url: 'https://pypi.org/project/openinference-instrumentation-langchain/' }],
  sources: [
    {
      kind: 'sdk',
      title: 'OpenInference (LangChain)',
      steps: [
        {
          title: 'Install the instrumentation',
          snippet: { language: 'bash', code: 'pip install openinference-instrumentation-langchain opentelemetry-sdk opentelemetry-exporter-otlp-proto-http' },
        },
        {
          title: 'Export the spans to Opsvorn',
          body: 'Run this once at start-up, before the first chain runs. ml_app groups the runs into an LLM application in Opsvorn.',
          snippet: {
            language: 'python',
            code: `from openinference.instrumentation.langchain import LangChainInstrumentor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider(resource=Resource.create({"service.name": "support-api", "ml_app": "support-assistant"}))
provider.add_span_processor(
    BatchSpanProcessor(OTLPSpanExporter(endpoint="{{baseUrl}}/v1/traces", headers={"Authorization": "Bearer {{ingestKey}}"}))
)
LangChainInstrumentor().instrument(tracer_provider=provider)`,
          },
        },
      ],
    },
    traceloopGuide({
      library: 'LangChain',
      install: 'langchain langchain-openai',
      example: `from langchain_core.prompts import ChatPromptTemplate
from langchain_openai import ChatOpenAI
from traceloop.sdk import Traceloop

Traceloop.init(app_name="support-assistant")

chain = ChatPromptTemplate.from_template("Summarise this ticket: {ticket}") | ChatOpenAI(model="gpt-4o-mini")
chain.invoke({"ticket": "Checkout fails with a 502 after the last deploy"})`,
    }),
  ],
});
