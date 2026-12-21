// Cheap detection of LLM spans (runs for every ingested span) and the attributes that hold content.
import { isLlmAttributes } from '../../shared/llm';
import type { Attrs } from './attrs';

/** Cheap enough for every ingested span; also used by the web UI on APM spans. */
export const isLlmSpan = (attrs: Attrs): boolean => isLlmAttributes(attrs);

/** Attribute keys that carry prompts, completions, tool payloads or retrieved text. */
const CONTENT_KEY = new RegExp(
  [
    String.raw`^gen_ai\.(?:input|output)\.messages(?:$|\.)`,
    String.raw`^gen_ai\.system_instructions(?:$|\.)`,
    String.raw`^gen_ai\.(?:prompt|completion)(?:$|\.\d)`,
    String.raw`^gen_ai\.tool\.call\.(?:arguments|result)$`,
    String.raw`^gen_ai\.retrieval\.(?:documents|query\.text)(?:$|\.)`,
    String.raw`^llm\.(?:input_messages|output_messages|prompts)(?:$|\.)`,
    String.raw`^llm\.prompt_template\.variables(?:$|\.)`,
    String.raw`^(?:input|output)\.value$`,
    String.raw`^retrieval\.documents(?:$|\.)`,
    String.raw`^reranker\.(?:input_documents|output_documents|query)(?:$|\.)`,
    String.raw`^embedding\.embeddings(?:$|\.)`,
    String.raw`^traceloop\.entity\.(?:input|output)$`,
    String.raw`^traceloop\.prompt\.template_variables(?:$|\.)`,
    String.raw`^ai\.prompt(?:$|\.)`,
    String.raw`^ai\.response\.(?:text|toolCalls|object)$`,
    String.raw`^ai\.toolCall\.(?:args|result)$`,
  ].join('|'),
);

export function isContentKey(key: string): boolean {
  return CONTENT_KEY.test(key);
}

/** Span events that carry message content (older GenAI conventions). */
export function isContentEvent(name: string): boolean {
  return (
    name === 'gen_ai.content.prompt' ||
    name === 'gen_ai.content.completion' ||
    name === 'gen_ai.choice' ||
    name === 'gen_ai.client.inference.operation.details' ||
    (name.startsWith('gen_ai.') && name.endsWith('.message'))
  );
}
