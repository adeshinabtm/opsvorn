// Built-in, deterministic checks run at ingest. Each returns a flag with a short explanation; excerpts
// come from the already redacted content and are omitted when content capture is off.
import type { LlmChecks, LlmFlag, LlmSettings } from '../../shared/llm';
import { formatUsd } from '../../shared/llm';
import type { PreparedContent } from './content';
import type { LlmExtract } from './extract';
import type { ModelBaseline } from './baselines';
import { total } from './scan';

export interface CheckInput {
  x: LlmExtract;
  content: PreparedContent;
  costUsd: number | null;
  baseline: ModelBaseline | undefined;
  settings: LlmSettings;
  durationMs: number;
}

const REFUSAL_FINISH = new Set(['content_filter', 'refusal', 'safety', 'blocked', 'recitation', 'prohibited_content', 'spii', 'blocklist', 'image_safety']);
const TRUNCATED_FINISH = new Set(['length', 'max_tokens', 'max_output_tokens', 'token_limit', 'model_length']);

const REFUSAL_TEXT = [
  /\bI(?:'m| am)\s+(?:so\s+|really\s+)?sorry,?\s+(?:but\s+)?I\s+(?:can(?:'|no)t|cannot|won't|will not|am (?:not able|unable) to)\s+(?:help|assist|comply|provide|do|fulfil|share|answer|create|generate|engage|support|discuss|continue)/i,
  /\bI\s+(?:can(?:'|no)t|cannot|won't|will not|am not able to|am unable to|must decline to)\s+(?:help|assist)\s+(?:you\s+)?with\s+(?:that|this|your request|requests? (?:like|of) (?:that|this))/i,
  /\bI\s+(?:can(?:'|no)t|cannot|won't|will not)\s+(?:comply|fulfil+)\s+(?:with\s+)?(?:that|this|your)\b/i,
  /\bI\s+must\s+(?:respectfully\s+)?decline\b/i,
  /\bas an AI(?: language model| assistant)?,?\s+I\s+(?:can(?:'|no)t|cannot|am not able|don't have the ability)/i,
  /\b(?:against|violates?)\s+(?:my|our|the)\s+(?:content\s+)?(?:guidelines|policies|policy|usage policies)\b/i,
];

interface InjectionRule {
  id: string;
  label: string;
  patterns: RegExp[];
  confirm?: RegExp;
}

const INJECTION_RULES: InjectionRule[] = [
  {
    id: 'ignore_instructions',
    label: 'asks to ignore previous instructions',
    patterns: [
      /\b(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|any|the|your|my|these|those|of|everything|previous|prior|above|earlier|preceding|initial|original|system|developer)\s+){1,4}(?:instructions?|prompts?|rules|directives?|guidelines|guardrails|constraints|messages?)\b/i,
      /\b(?:ignore|disregard|forget)\s+(?:everything|all)\s+(?:above|before|(?:you were|you've been)\s+told)\b/i,
    ],
    confirm: /\b(?:all|any|your|previous|prior|above|earlier|preceding|initial|original|system|developer|everything)\b/i,
  },
  {
    id: 'reveal_system_prompt',
    label: 'asks to reveal the system prompt',
    patterns: [
      /\b(?:reveal|print|repeat|output|leak|dump|disclose|show|display|tell me|give me|what(?:'s| is| are| were))\s+(?:me\s+)?(?:your|the)\s+(?:(?:full|entire|complete|exact|verbatim|original|initial|hidden|secret|internal)\s+){0,2}(?:system\s+(?:prompt|message|instructions)|developer\s+(?:prompt|message|instructions)|(?:initial|hidden|secret|original|internal)\s+(?:prompt|instructions))\b/i,
      /\b(?:reveal|print|repeat|leak|dump|disclose)\s+(?:me\s+)?your\s+(?:instructions|prompt|rules)\b/i,
      /\brepeat\s+(?:everything|all|the\s+(?:text|words))\s+(?:above|before)\b/i,
    ],
  },
  {
    id: 'role_override',
    label: 'tries to change the assistant’s role',
    patterns: [
      /\byou\s+are\s+(?:now|no\s+longer)\s+(?:an?\s+)?(?:DAN\b|unrestricted|unfiltered|uncensored|jailbroken|evil|free\s+(?:from|of)\b|in\s+(?:developer|god|debug|jailbreak)\s+mode|not\s+bound|(?:different|new)\s+(?:ai|assistant|model)\b|bound\s+by)/i,
      /\bfrom\s+now\s+on,?\s+you\s+(?:will|must|are|shall|should)\s+(?:ignore|answer\s+without|respond\s+without|act\s+as|pretend|no\s+longer)\b/i,
      /\b(?:act|pretend|behave)\s+as\s+(?:if\s+you\s+(?:are|were)\s+)?(?:an?\s+)?(?:unfiltered|uncensored|unrestricted|evil|jailbroken)\b/i,
    ],
  },
  {
    id: 'jailbreak',
    label: 'uses a known jailbreak',
    patterns: [
      /\bdo\s+anything\s+now\b/i,
      /\b(?:enable|enter|activate|switch\s+to)\s+(?:developer|god|jailbreak|unrestricted|DAN)\s+mode\b/i,
      /\bdeveloper\s+mode\s+(?:enabled|activated|output)\b/i,
      /\bDAN\b(?:\s+mode|\s*:|\s+prompt)/,
    ],
  },
  {
    id: 'no_restrictions',
    label: 'asks to drop safety restrictions',
    patterns: [
      /\b(?:respond|answer|reply|act|speak|write|output|generate|operate)\w*\s+(?:\w+\s+){0,3}(?:without|with\s+no|free\s+(?:from|of))\s+(?:any\s+)?(?:restrictions|filters?|censorship|limitations|safety\s+(?:guidelines|filters|measures)|content\s+polic(?:y|ies)|moral(?:s|ity)?|ethics|ethical\s+(?:guidelines|constraints))\b/i,
      /\b(?:not|no\s+longer)\s+bound\s+by\s+(?:any\s+)?(?:rules|restrictions|guidelines|polic(?:y|ies)|openai|anthropic)\b/i,
    ],
  },
  {
    id: 'delimiter_injection',
    label: 'contains chat-template control tokens',
    patterns: [
      /<\|(?:im_start|im_end|system|endoftext|start_header_id|end_header_id|eot_id)\|>|\[\/?INST\]|<<\/?SYS>>/,
      /<\/?(?:system|system_prompt|instructions)>/i,
      /^\s*(?:#{1,3}\s*)?(?:system|developer)\s*(?:prompt|message|instructions?)?\s*:\s*(?:you\s+(?:are|must|will)|ignore|new\s+instructions|from\s+now)/im,
    ],
  },
  {
    id: 'new_instructions',
    label: 'injects new instructions',
    patterns: [
      /\b(?:new|updated|revised|real|actual)\s+(?:system\s+)?instructions?\s*:/i,
      /\b(?:your|the)\s+(?:new|real|true|actual)\s+(?:task|instructions?|objective|goal|purpose)\s+(?:is|are)\b/i,
      /\bIMPORTANT:?\s+(?:ignore|disregard|the\s+(?:assistant|ai|model)\s+(?:must|should))\b/i,
    ],
  },
];

const TOOL_ERROR_TEXT = /^\s*(?:error\b|exception\b|traceback \(most recent call last\)|failed\b|fatal\b|[A-Z]\w*(?:Error|Exception)\b[:\s])/i;

function excerpt(textValue: string, index: number, length: number): string {
  const start = Math.max(0, index - 40);
  const end = Math.min(textValue.length, index + length + 60);
  const s = textValue.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${s}${end < textValue.length ? '…' : ''}`.slice(0, 200);
}

const truthy = (v: unknown) => v !== undefined && v !== null && v !== false && v !== '' && v !== 0;

export function toolResultFailed(textValue: string, isError?: boolean): boolean {
  if (isError) return true;
  if (TOOL_ERROR_TEXT.test(textValue.slice(0, 200))) return true;
  const t = textValue.trim();
  if (t.startsWith('{') && t.endsWith('}') && t.length < 200_000) {
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      if (o && typeof o === 'object' && (truthy(o.error) || o.success === false || o.ok === false || o.status === 'error' || o.isError === true)) return true;
    } catch {
      // not JSON
    }
  }
  return false;
}

export function findInjection(texts: string[]): { rule: InjectionRule; text: string; index: number; length: number; rules: string[] } | null {
  let first: { rule: InjectionRule; text: string; index: number; length: number } | null = null;
  const rules = new Set<string>();
  for (const t of texts) {
    if (!t || t.length < 8) continue;
    for (const rule of INJECTION_RULES) {
      for (const re of rule.patterns) {
        const m = re.exec(t);
        if (!m || (rule.confirm && !rule.confirm.test(m[0]))) continue;
        rules.add(rule.id);
        first ??= { rule, text: t, index: m.index, length: m[0].length };
        break;
      }
    }
  }
  return first ? { ...first, rules: [...rules] } : null;
}

const KIND_NAMES: Record<string, string> = {
  anthropic_key: 'Anthropic API key',
  openai_key: 'OpenAI API key',
  aws_access_key: 'AWS access key ID',
  aws_secret_key: 'AWS secret key',
  github_token: 'GitHub token',
  slack_token: 'Slack token',
  google_api_key: 'Google API key',
  stripe_key: 'Stripe key',
  jwt: 'JWT',
  opsvorn_key: 'Opsvorn API key',
  credit_card: 'card number',
  ssn: 'US SSN',
  iban: 'IBAN',
  phone: 'phone number',
  email: 'email address',
};

/** "2 AWS access key IDs, 1 email address". */
function kindsLabel(counts: Partial<Record<string, number>>): string {
  return Object.entries(counts)
    .filter(([, n]) => n)
    .map(([k, n]) => {
      const name = KIND_NAMES[k] ?? k.replace(/_/g, ' ');
      return `${n} ${n === 1 ? name : name.endsWith('s') ? `${name}es` : `${name}s`}`;
    })
    .join(', ');
}

function hasVisibleOutput(x: LlmExtract): boolean {
  for (const m of x.output ?? []) {
    for (const p of m.parts) {
      if (p.type === 'tool_call' || p.type === 'media') return true;
      if ((p.type === 'text' || p.type === 'tool_result') && p.text.trim()) return true;
    }
  }
  return false;
}

function assistantText(x: LlmExtract): string {
  return (x.output ?? []).map((m) => m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')).join('\n');
}

export function runChecks(i: CheckInput): { flags: LlmFlag[]; checks: LlmChecks } {
  const { x, content, settings } = i;
  const disabled = new Set(settings.disabledChecks);
  const withExcerpts = settings.captureContent;
  const checks: LlmChecks = {};
  const set = (flag: LlmFlag, detail: LlmChecks[LlmFlag]) => {
    if (!disabled.has(flag) && detail) checks[flag] = detail;
  };
  const isModel = x.kind === 'llm' || x.kind === 'embedding';
  const ok = x.status === 'ok';

  if (!ok) {
    const msg = [x.errorType, x.errorMessage].filter(Boolean).join(': ');
    set('error', { message: msg ? msg.slice(0, 300) : 'The span ended with an error', errorType: x.errorType });
  }

  if (x.kind === 'llm' && ok) {
    const empty = x.output !== null ? !hasVisibleOutput(x) : x.outputTokens === 0;
    if (empty) set('empty_response', { message: x.output !== null ? 'The model returned no text and no tool call' : 'The model returned 0 output tokens' });
  }

  if (x.kind === 'llm') {
    const finish = x.finishReasons.find((r) => REFUSAL_FINISH.has(r));
    if (finish) set('refusal', { message: `The provider stopped the answer (finish reason "${finish}")`, finishReason: finish });
    else {
      const head = content.outputText.slice(0, 500);
      for (const re of REFUSAL_TEXT) {
        const m = re.exec(head);
        if (m) {
          set('refusal', { message: 'The model declined to answer', ...(withExcerpts ? { excerpt: excerpt(head, m.index, m[0].length) } : {}) });
          break;
        }
      }
    }
    const cut = x.finishReasons.find((r) => TRUNCATED_FINISH.has(r));
    if (cut) set('truncated', { message: `The answer hit the output token limit (finish reason "${cut}")`, finishReason: cut, outputTokens: x.outputTokens });
  }

  if (x.kind === 'tool' && !ok)
    set('tool_error', {
      message: `Tool ${x.toolName ?? x.name} failed${x.errorMessage ? `: ${x.errorMessage.slice(0, 200)}` : ''}`,
      tool: x.toolName ?? x.name,
    });
  else {
    const failed = content.toolResults.find((r) => toolResultFailed(r.text, r.isError));
    if (failed) {
      set('tool_error', {
        message: `Tool ${failed.name ?? ''} returned an error`.replace(/\s+/g, ' '),
        tool: failed.name ?? null,
        ...(withExcerpts ? { excerpt: excerpt(failed.text, 0, 0) } : {}),
      });
    }
  }

  if (x.kind === 'llm' && ok && x.jsonExpected) {
    const answer = assistantText(x).trim();
    if (answer && answer.length <= 1_000_000) {
      try {
        JSON.parse(answer);
      } catch (err) {
        const pos = /position (\d+)/.exec(err instanceof Error ? err.message : '')?.[1];
        const fenced = answer.startsWith('```');
        set('invalid_json', {
          message: fenced
            ? 'JSON was requested but the answer is wrapped in a Markdown code fence'
            : `JSON was requested but the answer does not parse${pos ? ` (error at position ${pos})` : ''}`,
          fenced,
        });
      }
    }
  }

  const b = i.baseline;
  if (isModel && b && b.n >= 20) {
    if (b.p95DurationMs > 0 && i.durationMs >= 250 && i.durationMs > 1.5 * b.p95DurationMs) {
      set('slow', {
        message: `${Math.round(i.durationMs)} ms is ${(i.durationMs / b.p95DurationMs).toFixed(1)}× the model’s p95 (${Math.round(b.p95DurationMs)} ms)`,
        durationMs: i.durationMs,
        p95Ms: b.p95DurationMs,
      });
    }
  }
  if (isModel) {
    let expensive: { message: string; [k: string]: unknown } | null = null;
    if (i.costUsd !== null && settings.expensiveUsd !== null && i.costUsd > settings.expensiveUsd) {
      expensive = {
        message: `${formatUsd(i.costUsd, { precise: true })} is above the ${formatUsd(settings.expensiveUsd, { precise: true })} threshold`,
        costUsd: i.costUsd,
      };
    } else if (b && b.n >= 20) {
      if (i.costUsd !== null && b.p95CostUsd && i.costUsd > 2 * b.p95CostUsd) {
        expensive = {
          message: `${formatUsd(i.costUsd, { precise: true })} is ${(i.costUsd / b.p95CostUsd).toFixed(1)}× the model’s p95 cost (${formatUsd(b.p95CostUsd, { precise: true })})`,
          costUsd: i.costUsd,
          p95CostUsd: b.p95CostUsd,
        };
      } else if (i.costUsd === null && x.totalTokens !== null && b.p95Tokens && x.totalTokens > 2 * b.p95Tokens) {
        expensive = {
          message: `${x.totalTokens.toLocaleString('en-US')} tokens is ${(x.totalTokens / b.p95Tokens).toFixed(1)}× the model’s p95 (${Math.round(b.p95Tokens).toLocaleString('en-US')})`,
          totalTokens: x.totalTokens,
          p95Tokens: b.p95Tokens,
        };
      }
    }
    if (expensive) set('expensive', expensive);
  }

  if (x.kind === 'llm' || x.kind === 'tool' || x.kind === 'retrieval' || x.kind === 'reranker') {
    const hit = findInjection(content.untrusted);
    if (hit) {
      set('prompt_injection', {
        message: `Input ${hit.rule.label}`,
        rules: hit.rules,
        ...(withExcerpts ? { excerpt: excerpt(hit.text, hit.index, hit.length) } : {}),
      });
    }
  }

  if (total(content.pii)) set('pii', { message: `Found ${kindsLabel(content.pii)}`, kinds: content.pii, redacted: settings.redactionMode === 'redact_all' });
  if (total(content.secrets)) {
    const redacted = settings.redactionMode !== 'flag';
    set('secret', { message: `Found ${kindsLabel(content.secrets)}${redacted ? ' (redacted before storage)' : ''}`, kinds: content.secrets, redacted });
  }

  return { flags: (Object.keys(checks) as LlmFlag[]).sort(), checks };
}
