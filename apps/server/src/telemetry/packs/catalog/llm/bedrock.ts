import { defineTile } from '../../build';
import { traceloopGuide } from './_genai';

export default defineTile({
  id: 'bedrock',
  name: 'Amazon Bedrock',
  category: 'llm',
  link: '/llm/setup',
  description: 'Trace Amazon Bedrock model invocations in LLM Observability: prompts, completions, token usage, cost, latency and errors per model.',
  overview: `OpenLLMetry instruments boto3's bedrock-runtime client, so every model invocation becomes an OpenTelemetry GenAI span with the model, token usage, latency and errors, alongside the traces of the service that made it.

For account-level Bedrock metrics from CloudWatch (invocations, throttles, latency per model), connect the AWS account and install the Amazon Web Services packs.`,
  logo: { monogram: 'Br', color: '#01A88D' },
  keywords: ['bedrock', 'amazon bedrock', 'aws', 'llm', 'genai', 'claude', 'titan', 'llama', 'tokens'],
  links: [{ label: 'OpenLLMetry', url: 'https://github.com/traceloop/openllmetry' }],
  sources: [
    traceloopGuide({
      library: 'Amazon Bedrock',
      install: 'boto3',
      example: `import json

import boto3
from traceloop.sdk import Traceloop

Traceloop.init(app_name="support-assistant")

bedrock = boto3.client("bedrock-runtime", region_name="us-east-1")
response = bedrock.invoke_model(
    modelId="anthropic.claude-3-haiku-20240307-v1:0",
    body=json.dumps({
        "anthropic_version": "bedrock-2023-05-31",
        "max_tokens": 512,
        "messages": [{"role": "user", "content": "Summarise this ticket"}],
    }),
)`,
    }),
  ],
});
