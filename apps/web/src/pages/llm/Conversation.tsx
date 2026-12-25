import { clsx } from 'clsx';
import { AlertTriangle, Bot, Brain, ChevronDown, ChevronRight, FileText, Image, Scissors, Search, Settings2, User, Wrench } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import type { LlmDocument, LlmMessage, LlmPart, LlmSpanContent, LlmToolDefinition } from '@shared/llm';
import { CopyButton } from '../../components/data';
import { Badge } from '../../components/ui';
import { pluralize } from '../../lib/format';

// ------------------------------------------------------------------------------------------ json

const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

/** Pretty-printed JSON text when `text` parses as an object or array, otherwise null. */
export function prettyJson(text: string | null | undefined): string | null {
  if (!text) return null;
  const t = text.trim();
  if (!(t.startsWith('{') && t.endsWith('}')) && !(t.startsWith('[') && t.endsWith(']'))) return null;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return null;
  }
}

function highlight(json: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of json.matchAll(JSON_TOKEN)) {
    const at = m.index ?? 0;
    if (at > last) out.push(json.slice(last, at));
    if (m[1]) {
      out.push(
        <span key={at} className={m[2] ? 'text-sky-300' : 'text-emerald-300'}>
          {m[1]}
        </span>,
      );
      if (m[2]) out.push(m[2]);
    } else if (m[3]) {
      out.push(
        <span key={at} className="text-violet-300">
          {m[3]}
        </span>,
      );
    } else {
      out.push(
        <span key={at} className="text-amber-200">
          {m[4]}
        </span>,
      );
    }
    last = at + m[0].length;
  }
  if (last < json.length) out.push(json.slice(last));
  return out;
}

/** Syntax-highlighted JSON (a value, or text that parses as JSON) with a copy button. */
export function JsonBlock({ value, text, className, maxHeight = 360 }: { value?: unknown; text?: string; className?: string; maxHeight?: number }) {
  const json = useMemo(() => (text !== undefined ? (prettyJson(text) ?? text) : (JSON.stringify(value, null, 2) ?? 'null')), [value, text]);
  const nodes = useMemo(() => (json.length > 200_000 ? [json] : highlight(json)), [json]);
  return (
    <div className={clsx('group relative overflow-hidden rounded-md border border-zinc-800 bg-zinc-950/70', className)}>
      <pre className="overflow-auto p-2.5 pr-9 font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap text-zinc-300" style={{ maxHeight }}>
        {nodes}
      </pre>
      <div className="absolute top-1 right-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <CopyButton text={json} size="xs" />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ text

const CLAMP_CHARS = 1400;
const CLAMP_LINES = 22;

/** Long text collapsed to a readable height with a toggle; JSON is pretty-printed. */
export function ExpandableText({ text, className }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const json = useMemo(() => prettyJson(text), [text]);
  if (json) return <JsonBlock text={json} />;
  const long = text.length > CLAMP_CHARS || text.split('\n').length > CLAMP_LINES;
  return (
    <div className={className}>
      <div className={clsx('relative text-[13px] leading-relaxed break-words whitespace-pre-wrap text-zinc-200', long && !open && 'max-h-80 overflow-hidden')}>
        {text}
        {long && !open && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-zinc-900 to-transparent" />}
      </div>
      {long && (
        <button type="button" onClick={() => setOpen((o) => !o)} className="mt-1 cursor-pointer text-[11px] font-medium text-accent-300 hover:underline">
          {open ? 'Show less' : `Show all (${text.length.toLocaleString()} characters)`}
        </button>
      )}
    </div>
  );
}

function Collapsible({
  title,
  icon,
  count,
  children,
  defaultOpen = false,
}: {
  title: ReactNode;
  icon?: ReactNode;
  count?: number;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/30">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs font-medium text-zinc-300 hover:text-zinc-100 [&_svg]:size-3.5"
      >
        {open ? <ChevronDown className="text-zinc-500" /> : <ChevronRight className="text-zinc-500" />}
        {icon && <span className="text-zinc-500">{icon}</span>}
        {title}
        {count !== undefined && <span className="tabular rounded-full bg-zinc-800 px-1.5 py-px text-[10px] text-zinc-400">{count}</span>}
      </button>
      {open && <div className="space-y-2 border-t border-zinc-800/70 p-3">{children}</div>}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ messages

const ROLE_META: Record<string, { label: string; icon: typeof User; border: string; text: string }> = {
  system: { label: 'System', icon: Settings2, border: 'border-l-zinc-500', text: 'text-zinc-400' },
  developer: { label: 'Developer', icon: Settings2, border: 'border-l-zinc-500', text: 'text-zinc-400' },
  user: { label: 'User', icon: User, border: 'border-l-sky-400', text: 'text-sky-300' },
  human: { label: 'User', icon: User, border: 'border-l-sky-400', text: 'text-sky-300' },
  assistant: { label: 'Assistant', icon: Bot, border: 'border-l-accent-400', text: 'text-accent-300' },
  model: { label: 'Assistant', icon: Bot, border: 'border-l-accent-400', text: 'text-accent-300' },
  ai: { label: 'Assistant', icon: Bot, border: 'border-l-accent-400', text: 'text-accent-300' },
  tool: { label: 'Tool', icon: Wrench, border: 'border-l-amber-400', text: 'text-amber-300' },
  function: { label: 'Tool', icon: Wrench, border: 'border-l-amber-400', text: 'text-amber-300' },
};
const OTHER_ROLE = { label: '', icon: FileText, border: 'border-l-zinc-600', text: 'text-zinc-400' };

function Part({ part }: { part: LlmPart }) {
  switch (part.type) {
    case 'text':
      return <ExpandableText text={part.text} />;
    case 'reasoning':
      return (
        <details className="group rounded-md border border-zinc-800/80 bg-zinc-950/40">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-zinc-400 hover:text-zinc-200 [&::-webkit-details-marker]:hidden">
            <Brain className="size-3.5" />
            Reasoning
            <span className="text-zinc-600">· {part.text.length.toLocaleString()} characters</span>
            <ChevronRight className="ml-auto size-3.5 transition-transform group-open:rotate-90" />
          </summary>
          <div className="border-t border-zinc-800/70 px-2.5 py-2 text-[12.5px] leading-relaxed break-words whitespace-pre-wrap text-zinc-400 italic">
            {part.text}
          </div>
        </details>
      );
    case 'tool_call':
      return (
        <div className="overflow-hidden rounded-md border border-amber-500/25 bg-amber-500/[0.04]">
          <div className="flex items-center gap-2 px-2.5 py-1.5 text-xs">
            <Wrench className="size-3.5 text-amber-300" />
            <span className="text-zinc-400">Tool call</span>
            <span className="font-mono font-medium text-amber-200">{part.name}</span>
            {part.id && <span className="ml-auto truncate font-mono text-[10.5px] text-zinc-600">{part.id}</span>}
          </div>
          {part.arguments && part.arguments.trim() !== '' && part.arguments.trim() !== '{}' && (
            <div className="border-t border-amber-500/15 p-2">
              <JsonBlock text={part.arguments} className="border-zinc-800/60" maxHeight={260} />
            </div>
          )}
        </div>
      );
    case 'tool_result':
      return (
        <div className={clsx('overflow-hidden rounded-md border', part.isError ? 'border-rose-500/30 bg-rose-500/[0.05]' : 'border-zinc-800 bg-zinc-950/40')}>
          <div className="flex items-center gap-2 px-2.5 py-1.5 text-xs">
            {part.isError ? <AlertTriangle className="size-3.5 text-rose-300" /> : <Wrench className="size-3.5 text-zinc-500" />}
            <span className={part.isError ? 'text-rose-300' : 'text-zinc-400'}>{part.isError ? 'Tool error' : 'Tool result'}</span>
            {part.name && <span className="font-mono text-zinc-200">{part.name}</span>}
            {part.id && <span className="ml-auto truncate font-mono text-[10.5px] text-zinc-600">{part.id}</span>}
          </div>
          <div className="border-t border-zinc-800/60 p-2.5">
            <ExpandableText text={part.text} />
          </div>
        </div>
      );
    case 'media':
      return (
        <div className="flex min-w-0 items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950/40 px-2.5 py-1.5 text-xs text-zinc-400">
          <Image className="size-3.5 shrink-0" />
          <span className="shrink-0">{part.mime ?? 'media'}</span>
          {part.uri && (
            <span className="truncate font-mono text-[11px] text-zinc-500" title={part.uri}>
              {part.uri.startsWith('data:') ? `${part.uri.slice(0, 40)}…` : part.uri}
            </span>
          )}
          {part.text && <span className="truncate text-zinc-300">{part.text}</span>}
        </div>
      );
    default:
      return null;
  }
}

/** `hideRole` drops the role label when the surrounding section already says it (plain input/output values). */
export function MessageCard({ message, compact, hideRole }: { message: LlmMessage; compact?: boolean; hideRole?: boolean }) {
  const meta = ROLE_META[message.role.toLowerCase()] ?? OTHER_ROLE;
  const Icon = meta.icon;
  const isSystem = meta.label === 'System' || meta.label === 'Developer';
  return (
    <div className={clsx('rounded-lg border border-l-2 border-zinc-800 bg-zinc-900/60', meta.border, compact ? 'px-2.5 py-2' : 'px-3 py-2.5')}>
      {(!hideRole || message.name || message.finishReason) && (
        <div className="mb-1.5 flex items-center gap-2 text-[11px]">
          {!hideRole && (
            <span className={clsx('inline-flex items-center gap-1 font-semibold tracking-wide uppercase', meta.text)}>
              <Icon className="size-3.5" />
              {meta.label || message.role}
            </span>
          )}
          {message.name && <span className="truncate font-mono text-zinc-500">{message.name}</span>}
          {message.finishReason && (
            <Badge
              tone={/length|max_tokens/i.test(message.finishReason) ? 'amber' : /content_filter|safety|refusal/i.test(message.finishReason) ? 'rose' : 'slate'}
              className="ml-auto"
            >
              {message.finishReason}
            </Badge>
          )}
        </div>
      )}
      <div className={clsx('space-y-2', isSystem && '[&_.whitespace-pre-wrap]:text-zinc-400')}>
        {message.parts.length ? message.parts.map((p, i) => <Part key={i} part={p} />) : <div className="text-xs text-zinc-600 italic">empty message</div>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ extras

function Documents({ documents }: { documents: LlmDocument[] }) {
  return (
    <div className="space-y-2">
      {documents.map((d, i) => (
        <div key={i} className="rounded-md border border-zinc-800 bg-zinc-950/40 p-2.5">
          <div className="mb-1 flex items-center gap-2 text-[11px] text-zinc-500">
            <FileText className="size-3.5" />
            <span className="truncate font-mono text-zinc-300">{d.id ?? `document ${i + 1}`}</span>
            {d.score !== undefined && d.score !== null && (
              <span className="tabular ml-auto shrink-0 rounded bg-zinc-800 px-1.5 py-px text-zinc-300">score {Number(d.score.toPrecision(4))}</span>
            )}
          </div>
          {d.content ? <ExpandableText text={d.content} /> : <div className="text-xs text-zinc-600 italic">no content</div>}
          {d.metadata !== undefined && d.metadata !== null && (
            <div className="mt-2">
              <JsonBlock value={d.metadata} maxHeight={160} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function Tools({ tools }: { tools: LlmToolDefinition[] }) {
  return (
    <div className="space-y-2">
      {tools.map((t, i) => (
        <div key={i} className="rounded-md border border-zinc-800 bg-zinc-950/40 p-2.5">
          <div className="font-mono text-xs font-medium text-amber-200">{t.name}</div>
          {t.description && <div className="mt-0.5 text-xs text-zinc-400">{t.description}</div>}
          {t.parameters !== undefined && t.parameters !== null && (
            <div className="mt-2">
              <JsonBlock value={t.parameters} maxHeight={200} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function SectionLabel({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 pt-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
      {children}
      <span className="h-px flex-1 bg-zinc-800" />
      {right}
    </div>
  );
}

/** Prompt and response of one span: messages, tool calls, retrieved documents and template. */
export function Conversation({ content, compact, emptyHint }: { content: LlmSpanContent | null | undefined; compact?: boolean; emptyHint?: ReactNode }) {
  if (!content || (!content.input?.length && !content.output && !hasExtra(content))) {
    return (
      <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs leading-relaxed text-zinc-500">
        <div className="mb-1 font-medium text-zinc-400">No prompt or response content</div>
        {emptyHint ??
          'The instrumentation did not record message content for this span, or content capture is turned off in LLM settings. Tokens, cost, latency and checks are still recorded.'}
      </div>
    );
  }
  const x = content.extra;
  const inputLabel = Boolean(content.output || x.documents?.length);
  return (
    <div className="space-y-2.5">
      {x.template && (
        <Collapsible title="Prompt template" icon={<FileText />}>
          <ExpandableText text={x.template} />
          {x.variables && Object.keys(x.variables).length > 0 && (
            <>
              <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Variables</div>
              <JsonBlock value={x.variables} maxHeight={220} />
            </>
          )}
        </Collapsible>
      )}
      {x.tools && x.tools.length > 0 && (
        <Collapsible title="Tools available" icon={<Wrench />} count={x.tools.length}>
          <Tools tools={x.tools} />
        </Collapsible>
      )}
      {x.query && (
        <div className="rounded-lg border border-l-2 border-zinc-800 border-l-sky-400 bg-zinc-900/60 px-3 py-2.5">
          <div className="mb-1 inline-flex items-center gap-1 text-[11px] font-semibold tracking-wide text-sky-300 uppercase">
            <Search className="size-3.5" />
            Query
          </div>
          <ExpandableText text={x.query} />
        </div>
      )}
      {x.inputs && x.inputs.length > 0 && (
        <>
          <SectionLabel right={<span className="normal-case">{pluralize(x.inputs.length, 'input')}</span>}>Embedding inputs</SectionLabel>
          <div className="space-y-1.5">
            {x.inputs.slice(0, 50).map((t, i) => (
              <div
                key={i}
                className="rounded-md border border-zinc-800 bg-zinc-950/40 px-2.5 py-1.5 text-[12.5px] break-words whitespace-pre-wrap text-zinc-300"
              >
                {t}
              </div>
            ))}
            {x.inputs.length > 50 && <div className="text-xs text-zinc-500">…and {x.inputs.length - 50} more</div>}
          </div>
        </>
      )}
      {content.input && content.input.length > 0 && (
        <>
          {inputLabel && <SectionLabel>Input</SectionLabel>}
          {content.input.map((m, i) => (
            <MessageCard key={i} message={m} compact={compact} hideRole={inputLabel && m.role === 'input'} />
          ))}
        </>
      )}
      {x.documents && x.documents.length > 0 && (
        <>
          <SectionLabel right={<span className="normal-case">{pluralize(x.documents.length, 'document')}</span>}>Retrieved documents</SectionLabel>
          <Documents documents={x.documents} />
        </>
      )}
      {content.output && (
        <>
          <SectionLabel>Output</SectionLabel>
          {content.output.length === 0 ? (
            <div className="rounded-lg border border-dashed border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-xs text-amber-200/90">
              Empty response: the model returned no text and no tool call.
            </div>
          ) : (
            content.output.map((m, i) => <MessageCard key={i} message={m} compact={compact} hideRole={m.role === 'output'} />)
          )}
        </>
      )}
      {content.truncated && (
        <div className="flex items-center gap-1.5 text-[11px] text-amber-300/90">
          <Scissors className="size-3.5" />
          Content was cut to the maximum stored size (LLM settings → Max content per span).
        </div>
      )}
    </div>
  );
}

const hasExtra = (c: LlmSpanContent) =>
  Boolean(c.extra.template || c.extra.query || c.extra.tools?.length || c.extra.documents?.length || c.extra.inputs?.length);
