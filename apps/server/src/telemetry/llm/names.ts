// Provider and model name normalization, so the same model reported by different SDKs groups and
// prices the same way ("OpenAI" / "openai.chat" → openai, "us.anthropic.claude-…-v2:0" → claude-…).

const PROVIDER_ALIASES: Record<string, string> = {
  mistral: 'mistral_ai',
  mistralai: 'mistral_ai',
  vertex: 'gcp.vertex_ai',
  vertexai: 'gcp.vertex_ai',
  vertex_ai: 'gcp.vertex_ai',
  google: 'gcp.gemini',
  gemini: 'gcp.gemini',
  google_genai: 'gcp.gen_ai',
  bedrock: 'aws.bedrock',
  aws: 'aws.bedrock',
  'amazon-bedrock': 'aws.bedrock',
  azure: 'azure.ai.openai',
  azure_openai: 'azure.ai.openai',
  'azure-openai': 'azure.ai.openai',
  'az.ai.openai': 'azure.ai.openai',
  'az.ai.inference': 'azure.ai.inference',
  xai: 'x_ai',
  grok: 'x_ai',
  watsonx: 'ibm.watsonx.ai',
  together: 'together_ai',
  togetherai: 'together_ai',
};

/** Official GenAI provider names that contain a dot (everything else is cut at the first dot). */
const DOTTED = /^(?:gcp|aws|azure|az|ibm)\./;

export function normalizeProvider(value: string | null | undefined): string | null {
  if (!value) return null;
  let p = value.trim().toLowerCase();
  if (!p) return null;
  // Vercel AI SDK reports "openai.chat", "anthropic.messages", "google.generative-ai"…
  if (!DOTTED.test(p) && p.includes('.')) p = p.slice(0, p.indexOf('.'));
  return PROVIDER_ALIASES[p] ?? p;
}

/**
 * Lowercases and strips routing decorations: "openai/gpt-4o" (gateways), "models/gemini-1.5-pro",
 * Bedrock ids ("us.anthropic.claude-3-5-sonnet-20241022-v2:0") and Vertex "@date" suffixes.
 */
export function normalizeModel(value: string | null | undefined): string | null {
  if (!value) return null;
  let m = value.trim().toLowerCase();
  if (!m) return null;
  const slash = m.lastIndexOf('/');
  if (slash >= 0 && slash < m.length - 1) m = m.slice(slash + 1);
  m = m.replace(/^(?:us|eu|apac|global)\.(?=[a-z0-9-]+\.)/, '');
  m = m.replace(/^(?:anthropic|meta|amazon|cohere|mistral|ai21|deepseek|writer)\.(?=[a-z])/, '');
  m = m.replace(/-v\d+:\d+$/, '').replace(/@\d{8}$/, '');
  return m.slice(0, 200) || null;
}
