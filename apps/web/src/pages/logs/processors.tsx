// Log pipeline processors in the UI: metadata, defaults, client-side checks, one-line summaries
// and the per-type edit forms used by the pipeline editor.
import {
  GROK_PATTERNS,
  LOG_PROCESSOR_LABELS,
  LOG_PROCESSOR_TYPES,
  REDACT_PRESETS,
  type LogDateFormat,
  type LogProcessor,
  type LogProcessorType,
  type RedactPreset,
} from '@shared/logs';
import { tryParseSearch } from '@shared/search';
import { clsx } from 'clsx';
import {
  Binary,
  Braces,
  CalendarClock,
  Calculator,
  CircleDot,
  Filter,
  Globe,
  KeyRound,
  Link2,
  ListTree,
  MessageSquareText,
  MonitorSmartphone,
  Plus,
  Regex,
  Replace,
  Server,
  ShieldCheck,
  Tags,
  TextCursorInput,
  Waypoints,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Checkbox, Field, FormGrid, Input, KeyValueEditor, NumberInput, Select, TagInput, Textarea } from '../../components/form';

export type ProcessorGroup = 'Parse' | 'Remap' | 'Enrich' | 'Filter & protect';

export const PROCESSOR_INFO: Record<LogProcessorType, { group: ProcessorGroup; icon: LucideIcon; description: string }> = {
  grok: { group: 'Parse', icon: Binary, description: 'Extract attributes from unstructured text with named patterns like %{IP:client}.' },
  regex: { group: 'Parse', icon: Regex, description: 'Extract attributes with a regular expression and named groups.' },
  json: { group: 'Parse', icon: Braces, description: 'Parse JSON text in the message or an attribute into attributes.' },
  kv: { group: 'Parse', icon: KeyRound, description: 'Parse key=value pairs (logfmt and similar) into attributes.' },
  remap: { group: 'Remap', icon: Replace, description: 'Move or copy attributes and tags to another name, optionally converting the type.' },
  status_remapper: { group: 'Remap', icon: CircleDot, description: 'Set the log status from a level attribute (error, warn, syslog or OTel severity…).' },
  service_remapper: { group: 'Remap', icon: Server, description: 'Set the service from an attribute.' },
  message_remapper: { group: 'Remap', icon: MessageSquareText, description: 'Set the message from an attribute such as msg.' },
  date_remapper: { group: 'Remap', icon: CalendarClock, description: 'Set the log timestamp from an attribute (ISO 8601, epoch, HTTP dates…).' },
  trace_id_remapper: { group: 'Remap', icon: Waypoints, description: 'Link logs to traces: set the trace and span ids from attributes.' },
  category: { group: 'Enrich', icon: ListTree, description: 'Assign a category to logs matching search queries (first match wins).' },
  string_builder: { group: 'Enrich', icon: TextCursorInput, description: 'Build an attribute from a template like %{@http.method} %{@http.url}.' },
  arithmetic: { group: 'Enrich', icon: Calculator, description: 'Compute a numeric attribute from an expression over other attributes.' },
  lookup: { group: 'Enrich', icon: ListTree, description: 'Map the values of an attribute to new values with a static table.' },
  url_parser: { group: 'Enrich', icon: Link2, description: 'Split a URL into scheme, host, port, path and query parameters.' },
  user_agent_parser: { group: 'Enrich', icon: MonitorSmartphone, description: 'Detect browser, OS and device from a User-Agent string.' },
  add_tag: { group: 'Enrich', icon: Tags, description: 'Add static tags.' },
  set_attribute: { group: 'Enrich', icon: Globe, description: 'Set static attribute values.' },
  exclusion: { group: 'Filter & protect', icon: Filter, description: 'Drop matching logs, or keep only a sample of them.' },
  redact: { group: 'Filter & protect', icon: ShieldCheck, description: 'Mask emails, card numbers, IPs, tokens and custom patterns before storage.' },
};

export const PROCESSOR_GROUPS: ProcessorGroup[] = ['Parse', 'Remap', 'Enrich', 'Filter & protect'];

export const REDACT_PRESET_LABELS: Record<RedactPreset, string> = {
  email: 'Email addresses',
  credit_card: 'Credit card numbers (Luhn-checked)',
  ipv4: 'IPv4 addresses',
  bearer_token: 'Bearer tokens',
  api_key: 'API keys and secrets (key=…)',
  jwt: 'JSON Web Tokens',
};

export function defaultProcessor(type: LogProcessorType): LogProcessor {
  switch (type) {
    case 'grok':
      return { type, rules: [] };
    case 'regex':
      return { type, pattern: '' };
    case 'json':
      return { type };
    case 'kv':
      return { type };
    case 'remap':
      return { type, sources: [], target: '' };
    case 'status_remapper':
      return { type, sources: ['level', 'severity', 'status'] };
    case 'service_remapper':
      return { type, sources: ['service', 'app'] };
    case 'message_remapper':
      return { type, sources: ['msg', 'message'] };
    case 'date_remapper':
      return { type, sources: ['timestamp', 'time', 'ts', 'date'], format: 'auto' };
    case 'trace_id_remapper':
      return { type, sources: ['trace_id', 'traceId', 'dd.trace_id'], spanSources: ['span_id', 'spanId', 'dd.span_id'] };
    case 'category':
      return { type, target: '', rules: [{ query: '', value: '' }] };
    case 'string_builder':
      return { type, target: '', template: '' };
    case 'arithmetic':
      return { type, target: '', expression: '' };
    case 'lookup':
      return { type, source: '', target: '', table: {} };
    case 'url_parser':
      return { type };
    case 'user_agent_parser':
      return { type };
    case 'exclusion':
      return { type, query: '', rate: 0 };
    case 'redact':
      return { type, presets: ['email', 'credit_card', 'bearer_token', 'api_key', 'jwt'] };
    case 'add_tag':
      return { type, tags: {} };
    case 'set_attribute':
      return { type, attributes: {} };
  }
}

const lines = (list: string[] | undefined) => (list ?? []).map((s) => s.trim()).filter(Boolean);

/** The processor as it should be saved: blank list entries dropped. */
export function cleanProcessor(p: LogProcessor): LogProcessor {
  switch (p.type) {
    case 'grok':
      return { ...p, rules: lines(p.rules) };
    case 'redact':
      return { ...p, patterns: p.patterns ? lines(p.patterns) : undefined };
    case 'category':
      return { ...p, rules: p.rules.filter((r) => r.query.trim() || r.value.trim()) };
    default:
      return p;
  }
}

/** Search query problem, or null when it parses. */
export function queryProblem(query: string | undefined): string | null {
  if (!query?.trim()) return null;
  const parsed = tryParseSearch(query);
  return parsed.error ? parsed.error.message : null;
}

function regexProblem(pattern: string, flags = ''): string | null {
  try {
    new RegExp(pattern, flags);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message.replace(/^Invalid regular expression: /, '') : 'Invalid regular expression';
  }
}

/** What is missing or wrong in a processor before it can be saved, or null. */
export function processorProblem(p: LogProcessor): string | null {
  const filter = queryProblem(p.filter);
  if (filter) return `Filter: ${filter}`;
  switch (p.type) {
    case 'grok':
      return lines(p.rules).length ? null : 'Add at least one match rule';
    case 'regex':
      return p.pattern.trim() ? regexProblem(p.pattern, p.caseInsensitive ? 'i' : '') : 'Enter a regular expression';
    case 'remap':
      return !p.sources.length ? 'Add a source' : !p.target.trim() ? 'Enter a target' : null;
    case 'status_remapper':
    case 'service_remapper':
    case 'message_remapper':
    case 'date_remapper':
      return p.sources.length ? null : 'Add at least one source attribute';
    case 'trace_id_remapper':
      return p.sources.length || p.spanSources?.length ? null : 'Add a trace id or span id attribute';
    case 'category': {
      if (!p.target.trim()) return 'Enter a target attribute';
      const rules = p.rules.filter((r) => r.query.trim() || r.value.trim());
      if (!rules.length) return 'Add at least one rule';
      for (const r of rules) {
        const problem = queryProblem(r.query);
        if (problem) return `Rule “${r.query}”: ${problem}`;
      }
      return null;
    }
    case 'string_builder':
      return !p.target.trim() ? 'Enter a target attribute' : !p.template.trim() ? 'Enter a template' : null;
    case 'arithmetic':
      return !p.target.trim() ? 'Enter a target attribute' : !p.expression.trim() ? 'Enter an expression' : null;
    case 'lookup':
      return !p.source.trim() ? 'Enter a source attribute' : !p.target.trim() ? 'Enter a target attribute' : Object.keys(p.table).length ? null : 'Add at least one table entry';
    case 'exclusion':
      return queryProblem(p.query);
    case 'redact': {
      if (!p.presets?.length && !lines(p.patterns).length) return 'Choose a preset or add a pattern';
      for (const pattern of lines(p.patterns)) {
        const problem = regexProblem(pattern);
        if (problem) return `Pattern ${pattern}: ${problem}`;
      }
      return null;
    }
    case 'add_tag':
      return Object.keys(p.tags).length ? null : 'Add at least one tag';
    case 'set_attribute':
      return Object.keys(p.attributes).length ? null : 'Add at least one attribute';
    default:
      return null;
  }
}

const list = (items: string[] | undefined, max = 3) => {
  const xs = items ?? [];
  return xs.length > max ? `${xs.slice(0, max).join(', ')} +${xs.length - max}` : xs.join(', ');
};

/** One-line description of what the processor does. */
export function processorSummary(p: LogProcessor): string {
  switch (p.type) {
    case 'grok':
      return `${p.source || 'message'} · ${lines(p.rules).length} rule${lines(p.rules).length === 1 ? '' : 's'}`;
    case 'regex':
      return `${p.source || 'message'} ~ /${p.pattern}/`;
    case 'json':
      return `${p.source || 'message'} → ${p.target || 'attributes'}`;
    case 'kv':
      return `${p.source || 'message'} → ${p.target || 'attributes'} (${p.kvSeparator || '='})`;
    case 'remap':
      return `${list(p.sources)} → ${p.targetType === 'tag' ? 'tag ' : ''}${p.target}${p.preserveSource ? ' (copy)' : ''}`;
    case 'status_remapper':
    case 'service_remapper':
    case 'message_remapper':
    case 'date_remapper':
      return `from ${list(p.sources)}`;
    case 'trace_id_remapper':
      return `from ${list(p.sources)}${p.spanSources?.length ? ` · span ${list(p.spanSources, 2)}` : ''}`;
    case 'category':
      return `${p.target} · ${p.rules.length} rule${p.rules.length === 1 ? '' : 's'}`;
    case 'string_builder':
      return `${p.target} = ${p.template}`;
    case 'arithmetic':
      return `${p.target} = ${p.expression}`;
    case 'lookup':
      return `${p.source} → ${p.target} · ${Object.keys(p.table).length} entries`;
    case 'url_parser':
      return `${p.source || 'http.url'} → ${p.target || 'http.url_details'}`;
    case 'user_agent_parser':
      return `${p.source || 'http.useragent'} → ${p.target || 'http.useragent_details'}`;
    case 'exclusion': {
      const keep = Math.round((p.rate ?? 0) * 1000) / 10;
      return `${p.query?.trim() || 'all logs'} · ${keep ? `keep ${keep}%` : 'drop all'}`;
    }
    case 'redact':
      return [...(p.presets ?? []), ...lines(p.patterns).map((x) => `/${x}/`)].join(', ') || 'nothing';
    case 'add_tag':
      return Object.entries(p.tags)
        .map(([k, v]) => `${k}:${v}`)
        .join(', ');
    case 'set_attribute':
      return Object.entries(p.attributes)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(', ');
  }
}

export const processorLabel = (p: LogProcessor) => p.name?.trim() || LOG_PROCESSOR_LABELS[p.type];

// ------------------------------------------------------------------------------------- JSON

type Kind = 'string' | 'boolean' | 'number' | 'strings' | 'stringMap' | 'valueMap' | 'rules';

const KIND_LABELS: Record<Kind, string> = {
  string: 'a string',
  boolean: 'true or false',
  number: 'a number',
  strings: 'an array of strings',
  stringMap: 'an object of string values',
  valueMap: 'an object of string, number, boolean or null values',
  rules: 'an array of {"query", "value"} objects',
};

const COMMON_FIELDS: Record<string, Kind> = { name: 'string', enabled: 'boolean', filter: 'string' };

const PROCESSOR_FIELDS: Record<LogProcessorType, Record<string, Kind>> = {
  grok: { source: 'string', rules: 'strings', patterns: 'stringMap', partial: 'boolean' },
  regex: { source: 'string', pattern: 'string', caseInsensitive: 'boolean', target: 'string' },
  json: { source: 'string', target: 'string', override: 'boolean' },
  kv: { source: 'string', target: 'string', kvSeparator: 'string', pairSeparator: 'string', quotes: 'string', convertNumbers: 'boolean', override: 'boolean' },
  remap: { sources: 'strings', sourceType: 'string', target: 'string', targetType: 'string', preserveSource: 'boolean', overrideOnConflict: 'boolean', targetFormat: 'string' },
  status_remapper: { sources: 'strings' },
  service_remapper: { sources: 'strings' },
  message_remapper: { sources: 'strings' },
  date_remapper: { sources: 'strings', format: 'string' },
  trace_id_remapper: { sources: 'strings', spanSources: 'strings' },
  category: { target: 'string', rules: 'rules' },
  string_builder: { target: 'string', template: 'string', replaceMissing: 'boolean' },
  arithmetic: { target: 'string', expression: 'string', replaceMissing: 'boolean' },
  lookup: { source: 'string', target: 'string', table: 'stringMap', defaultValue: 'string', caseInsensitive: 'boolean' },
  url_parser: { source: 'string', target: 'string' },
  user_agent_parser: { source: 'string', target: 'string' },
  exclusion: { query: 'string', rate: 'number' },
  redact: { presets: 'strings', patterns: 'strings', replacement: 'string', sources: 'strings' },
  add_tag: { tags: 'stringMap', override: 'boolean' },
  set_attribute: { attributes: 'valueMap', override: 'boolean' },
};

/** Required fields and their empty values, filled in when JSON omits them. */
const REQUIRED_FIELDS: Partial<Record<LogProcessorType, Record<string, unknown>>> = {
  grok: { rules: [] },
  regex: { pattern: '' },
  remap: { sources: [], target: '' },
  status_remapper: { sources: [] },
  service_remapper: { sources: [] },
  message_remapper: { sources: [] },
  date_remapper: { sources: [] },
  trace_id_remapper: { sources: [] },
  category: { target: '', rules: [] },
  string_builder: { target: '', template: '' },
  arithmetic: { target: '', expression: '' },
  lookup: { source: '', target: '', table: {} },
  add_tag: { tags: {} },
  set_attribute: { attributes: {} },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function hasKind(kind: Kind, v: unknown): boolean {
  switch (kind) {
    case 'string':
    case 'boolean':
      return typeof v === kind;
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'strings':
      return Array.isArray(v) && v.every((x) => typeof x === 'string');
    case 'stringMap':
      return isObject(v) && Object.values(v).every((x) => typeof x === 'string');
    case 'valueMap':
      return isObject(v) && Object.values(v).every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x));
    case 'rules':
      return Array.isArray(v) && v.every((r) => isObject(r) && typeof r.query === 'string' && typeof r.value === 'string');
  }
}

/** Checks the shape of a processor written as JSON; throws an Error describing the first problem. */
export function processorFromJson(value: unknown, where = 'Processor'): LogProcessor {
  if (!isObject(value)) throw new Error(`${where} must be a JSON object`);
  const type = value.type;
  if (typeof type !== 'string' || !(LOG_PROCESSOR_TYPES as string[]).includes(type)) {
    throw new Error(`${where}: unknown type ${JSON.stringify(type ?? null)}; expected one of ${LOG_PROCESSOR_TYPES.join(', ')}`);
  }
  const t = type as LogProcessorType;
  const fields = { ...COMMON_FIELDS, ...PROCESSOR_FIELDS[t] };
  const out: Record<string, unknown> = { type: t, ...REQUIRED_FIELDS[t] };
  for (const [key, v] of Object.entries(value)) {
    if (key === 'type' || v === null || v === undefined) continue;
    const kind = fields[key];
    if (!kind) throw new Error(`${where}: unknown field “${key}” for ${LOG_PROCESSOR_LABELS[t]}`);
    if (!hasKind(kind, v)) throw new Error(`${where}: “${key}” must be ${KIND_LABELS[kind]}`);
    out[key] = v;
  }
  return out as unknown as LogProcessor;
}

/** Parses a whole pipeline written as JSON (as shown by the editor's JSON view). */
export function pipelineFromJson(text: string): { name: string; filter: string; enabled: boolean; processors: LogProcessor[] } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (Array.isArray(value)) value = { processors: value };
  if (!isObject(value)) throw new Error('Expected a JSON object with "processors"');
  const { name, filter, enabled, processors } = value;
  if (name !== undefined && typeof name !== 'string') throw new Error('“name” must be a string');
  if (filter !== undefined && filter !== null && typeof filter !== 'string') throw new Error('“filter” must be a string');
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('“enabled” must be true or false');
  if (processors !== undefined && !Array.isArray(processors)) throw new Error('“processors” must be an array');
  return {
    name: name ?? '',
    filter: filter ?? '',
    enabled: enabled ?? true,
    processors: (processors ?? []).map((p, i) => processorFromJson(p, `Processor ${i + 1}`)),
  };
}

// ------------------------------------------------------------------------------------- inputs

const opt = (v: string) => (v.trim() ? v : undefined);

function PathInput({ value, onChange, placeholder, disabled }: { value: string | undefined; onChange: (v: string | undefined) => void; placeholder?: string; disabled?: boolean }) {
  return <Input inputSize="sm" mono value={value ?? ''} onChange={(e) => onChange(opt(e.target.value))} placeholder={placeholder} disabled={disabled} />;
}

/** Search query input with inline syntax checking. */
export function QueryInput({
  value,
  onChange,
  placeholder = 'All logs',
  disabled,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  const problem = queryProblem(value);
  return (
    <div className={clsx('flex min-w-0 flex-col gap-1', className)}>
      <Input
        inputSize="sm"
        mono
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={Boolean(problem)}
        className={clsx(problem && 'border-rose-500/60')}
      />
      {problem && <span className="text-[11px] text-rose-300">{problem}</span>}
    </div>
  );
}

/** One entry per line. */
function LinesInput({ value, onChange, placeholder, rows = 3, disabled }: { value: string[] | undefined; onChange: (v: string[]) => void; placeholder?: string; rows?: number; disabled?: boolean }) {
  return (
    <Textarea
      mono
      rows={rows}
      value={(value ?? []).join('\n')}
      onChange={(e) => onChange(e.target.value.split('\n'))}
      placeholder={placeholder}
      disabled={disabled}
      spellCheck={false}
      className="text-xs"
    />
  );
}

function Sources({ label = 'Source attributes', value, onChange, hint, disabled }: { label?: string; value: string[] | undefined; onChange: (v: string[]) => void; hint?: ReactNode; disabled?: boolean }) {
  return (
    <Field label={label} hint={hint ?? 'Tried in order; the first one present is used. Press Enter after each name.'}>
      {disabled ? <ReadOnlyList items={value ?? []} /> : <TagInput value={value ?? []} onChange={onChange} placeholder="e.g. level" />}
    </Field>
  );
}

function ReadOnlyList({ items }: { items: string[] }) {
  return (
    <div className="flex flex-wrap gap-1">
      {items.length ? (
        items.map((i) => (
          <span key={i} className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
            {i}
          </span>
        ))
      ) : (
        <span className="text-xs text-zinc-500">—</span>
      )}
    </div>
  );
}

/** Auto-typed static value: numbers, true/false and null keep their JSON type. */
function typedValue(v: string): string | number | boolean | null {
  const t = v.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t) && Number.isFinite(Number(t))) return Number(t);
  return v;
}

// ------------------------------------------------------------------------------------- forms

/** Fields specific to the processor type (name, enabled and filter are edited by the card). */
export function ProcessorFields({ processor: p, onChange, readOnly = false }: { processor: LogProcessor; onChange: (p: LogProcessor) => void; readOnly?: boolean }) {
  const ro = readOnly;
  switch (p.type) {
    case 'grok': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <div className="space-y-3">
          <FormGrid>
            <Field label="Parse" hint="Attribute to parse; empty for the message.">
              <PathInput value={p.source} onChange={(source) => set({ source })} placeholder="message" disabled={ro} />
            </Field>
            <Field label="Matching">
              <Checkbox checked={Boolean(p.partial)} onChange={(partial) => set({ partial: partial || undefined })} label="Allow partial matches" disabled={ro} />
            </Field>
          </FormGrid>
          <Field label="Match rules" hint={<>One rule per line, tried in order. Use %{'{'}PATTERN:attribute{'}'} and %{'{'}PATTERN:attribute:int{'}'} (also float, bool, json).</>}>
            <LinesInput
              value={p.rules}
              onChange={(rules) => set({ rules })}
              rows={3}
              disabled={ro}
              placeholder={'%{IPORHOST:network.client.ip} %{WORD:http.method} %{URIPATHPARAM:http.url} %{INT:http.status_code:int}\n%{TIMESTAMP_ISO8601:timestamp} %{LOGLEVEL:level} %{GREEDYDATA:msg}'}
            />
          </Field>
          <GrokPatternHelp />
          <Field label="Custom patterns" hint="Named patterns usable in the rules as %{NAME}.">
            {ro ? (
              <ReadOnlyList items={Object.entries(p.patterns ?? {}).map(([k, v]) => `${k} = ${v}`)} />
            ) : (
              <KeyValueEditor value={p.patterns} onChange={(patterns) => set({ patterns: Object.keys(patterns).length ? patterns : undefined })} keyPlaceholder="NAME" valuePlaceholder="regular expression" addLabel="Add pattern" />
            )}
          </Field>
        </div>
      );
    }
    case 'regex': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <div className="space-y-3">
          <Field label="Regular expression" hint="Named groups become attributes; use __ for dots: (?<http__method>[A-Z]+) sets http.method.">
            <Input inputSize="sm" mono value={p.pattern} onChange={(e) => set({ pattern: e.target.value })} placeholder="user=(?<usr__id>\d+) took (?<duration_ms>\d+)ms" disabled={ro} />
          </Field>
          <FormGrid cols={3}>
            <Field label="Parse">
              <PathInput value={p.source} onChange={(source) => set({ source })} placeholder="message" disabled={ro} />
            </Field>
            <Field label="Target prefix">
              <PathInput value={p.target} onChange={(target) => set({ target })} placeholder="attribute root" disabled={ro} />
            </Field>
            <Field label="Options">
              <Checkbox checked={Boolean(p.caseInsensitive)} onChange={(v) => set({ caseInsensitive: v || undefined })} label="Case insensitive" disabled={ro} />
            </Field>
          </FormGrid>
        </div>
      );
    }
    case 'json': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <FormGrid cols={3}>
          <Field label="Parse">
            <PathInput value={p.source} onChange={(source) => set({ source })} placeholder="message" disabled={ro} />
          </Field>
          <Field label="Into">
            <PathInput value={p.target} onChange={(target) => set({ target })} placeholder="attribute root" disabled={ro} />
          </Field>
          <Field label="Conflicts">
            <Checkbox checked={p.override !== false} onChange={(v) => set({ override: v ? undefined : false })} label="Overwrite existing" disabled={ro} />
          </Field>
        </FormGrid>
      );
    }
    case 'kv': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <div className="space-y-3">
          <FormGrid cols={3}>
            <Field label="Parse">
              <PathInput value={p.source} onChange={(source) => set({ source })} placeholder="message" disabled={ro} />
            </Field>
            <Field label="Into">
              <PathInput value={p.target} onChange={(target) => set({ target })} placeholder="attribute root" disabled={ro} />
            </Field>
            <Field label="Quotes">
              <Input inputSize="sm" mono value={p.quotes ?? ''} onChange={(e) => set({ quotes: opt(e.target.value) })} placeholder={`"'`} maxLength={4} disabled={ro} />
            </Field>
            <Field label="Key/value separator">
              <Input inputSize="sm" mono value={p.kvSeparator ?? ''} onChange={(e) => set({ kvSeparator: e.target.value || undefined })} placeholder="=" maxLength={5} disabled={ro} />
            </Field>
            <Field label="Pair separator">
              <Input inputSize="sm" mono value={p.pairSeparator ?? ''} onChange={(e) => set({ pairSeparator: e.target.value || undefined })} placeholder="whitespace" maxLength={5} disabled={ro} />
            </Field>
          </FormGrid>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <Checkbox checked={p.convertNumbers !== false} onChange={(v) => set({ convertNumbers: v ? undefined : false })} label="Store numbers as numbers" disabled={ro} />
            <Checkbox checked={p.override !== false} onChange={(v) => set({ override: v ? undefined : false })} label="Overwrite existing attributes" disabled={ro} />
          </div>
        </div>
      );
    }
    case 'remap': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <div className="space-y-3">
          <FormGrid>
            <Sources label="Sources" value={p.sources} onChange={(sources) => set({ sources })} disabled={ro} />
            <Field label="Source type">
              <Select inputSize="sm" value={p.sourceType ?? 'attribute'} onChange={(e) => set({ sourceType: e.target.value === 'tag' ? 'tag' : undefined })} disabled={ro} options={[{ value: 'attribute', label: 'Attribute' }, { value: 'tag', label: 'Tag' }]} />
            </Field>
            <Field label="Target">
              <Input inputSize="sm" mono value={p.target} onChange={(e) => set({ target: e.target.value })} placeholder="http.status_code" disabled={ro} />
            </Field>
            <Field label="Target type">
              <Select inputSize="sm" value={p.targetType ?? 'attribute'} onChange={(e) => set({ targetType: e.target.value === 'tag' ? 'tag' : undefined })} disabled={ro} options={[{ value: 'attribute', label: 'Attribute' }, { value: 'tag', label: 'Tag' }]} />
            </Field>
            <Field label="Convert to">
              <Select
                inputSize="sm"
                value={p.targetFormat ?? 'auto'}
                onChange={(e) => set({ targetFormat: e.target.value === 'auto' ? undefined : (e.target.value as 'string' | 'integer' | 'double') })}
                disabled={ro}
                options={[
                  { value: 'auto', label: 'Keep the type' },
                  { value: 'string', label: 'String' },
                  { value: 'integer', label: 'Integer' },
                  { value: 'double', label: 'Double' },
                ]}
              />
            </Field>
          </FormGrid>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <Checkbox checked={Boolean(p.preserveSource)} onChange={(v) => set({ preserveSource: v || undefined })} label="Keep the source (copy)" disabled={ro} />
            <Checkbox checked={Boolean(p.overrideOnConflict)} onChange={(v) => set({ overrideOnConflict: v || undefined })} label="Overwrite an existing target" disabled={ro} />
          </div>
        </div>
      );
    }
    case 'status_remapper':
      return (
        <Sources
          value={p.sources}
          onChange={(sources) => onChange({ ...p, sources })}
          disabled={ro}
          hint="Understands level names (fatal, err, warning, notice…), syslog severities 0–7, OpenTelemetry severity numbers and pino/bunyan levels."
        />
      );
    case 'service_remapper':
    case 'message_remapper':
      return <Sources value={p.sources} onChange={(sources) => onChange({ ...p, sources })} disabled={ro} />;
    case 'date_remapper':
      return (
        <FormGrid>
          <Sources value={p.sources} onChange={(sources) => onChange({ ...p, sources })} disabled={ro} />
          <Field label="Format">
            <Select
              inputSize="sm"
              value={p.format ?? 'auto'}
              onChange={(e) => onChange({ ...p, format: e.target.value as LogDateFormat })}
              disabled={ro}
              options={[
                { value: 'auto', label: 'Detect (ISO 8601, RFC 2822, access log, syslog, epoch)' },
                { value: 'epoch_s', label: 'Epoch seconds' },
                { value: 'epoch_ms', label: 'Epoch milliseconds' },
                { value: 'epoch_us', label: 'Epoch microseconds' },
                { value: 'epoch_ns', label: 'Epoch nanoseconds' },
              ]}
            />
          </Field>
        </FormGrid>
      );
    case 'trace_id_remapper':
      return (
        <FormGrid>
          <Sources label="Trace id attributes" value={p.sources} onChange={(sources) => onChange({ ...p, sources })} disabled={ro} hint="Hex, UUID or decimal (Datadog) ids." />
          <Sources label="Span id attributes" value={p.spanSources} onChange={(spanSources) => onChange({ ...p, spanSources })} disabled={ro} hint="Optional." />
        </FormGrid>
      );
    case 'category': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <div className="space-y-3">
          <Field label="Target attribute">
            <Input inputSize="sm" mono value={p.target} onChange={(e) => set({ target: e.target.value })} placeholder="http.status_category" disabled={ro} className="max-w-sm" />
          </Field>
          <Field label="Rules" hint="The value of the first rule whose query matches is assigned.">
            <div className="space-y-1.5">
              {p.rules.map((r, i) => (
                <div key={i} className="flex items-start gap-1.5">
                  <span className="mt-1.5 w-5 shrink-0 text-right text-[11px] text-zinc-600 tabular-nums">{i + 1}.</span>
                  <QueryInput value={r.query} onChange={(query) => set({ rules: p.rules.map((x, j) => (j === i ? { ...x, query } : x)) })} placeholder="@http.status_code:[500 TO 599]" disabled={ro} className="flex-1" />
                  <span className="mt-1.5 text-xs text-zinc-600">→</span>
                  <Input inputSize="sm" mono value={r.value} onChange={(e) => set({ rules: p.rules.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })} placeholder="value" disabled={ro} className="w-36" />
                  {!ro && (
                    <button
                      type="button"
                      aria-label="Remove rule"
                      onClick={() => set({ rules: p.rules.filter((_, j) => j !== i) })}
                      className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </div>
              ))}
              {!ro && (
                <button type="button" onClick={() => set({ rules: [...p.rules, { query: '', value: '' }] })} className="inline-flex cursor-pointer items-center gap-1 px-6 text-xs text-accent-300 hover:text-accent-200">
                  <Plus className="size-3.5" /> Add rule
                </button>
              )}
            </div>
          </Field>
        </div>
      );
    }
    case 'string_builder': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <div className="space-y-3">
          <FormGrid>
            <Field label="Target attribute">
              <Input inputSize="sm" mono value={p.target} onChange={(e) => set({ target: e.target.value })} placeholder="http.request_line" disabled={ro} />
            </Field>
            <Field label="Missing references">
              <Checkbox checked={Boolean(p.replaceMissing)} onChange={(v) => set({ replaceMissing: v || undefined })} label="Use an empty string (else skip the log)" disabled={ro} />
            </Field>
          </FormGrid>
          <Field label="Template" hint="Reference attributes as %{@path}, reserved fields as %{service} and tags as %{team}.">
            <Input inputSize="sm" mono value={p.template} onChange={(e) => set({ template: e.target.value })} placeholder="%{@http.method} %{@http.url}" disabled={ro} />
          </Field>
        </div>
      );
    }
    case 'arithmetic': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <div className="space-y-3">
          <FormGrid>
            <Field label="Target attribute">
              <Input inputSize="sm" mono value={p.target} onChange={(e) => set({ target: e.target.value })} placeholder="duration_ms" disabled={ro} />
            </Field>
            <Field label="Missing attributes">
              <Checkbox checked={Boolean(p.replaceMissing)} onChange={(v) => set({ replaceMissing: v || undefined })} label="Count as 0 (else skip the log)" disabled={ro} />
            </Field>
          </FormGrid>
          <Field label="Expression" hint="+ − * / % and parentheses over numbers and attributes; functions abs, round(x, digits), ceil, floor, sqrt, min, max.">
            <Input inputSize="sm" mono value={p.expression} onChange={(e) => set({ expression: e.target.value })} placeholder="(@response_time - @queue_time) * 1000" disabled={ro} />
          </Field>
        </div>
      );
    }
    case 'lookup': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <div className="space-y-3">
          <FormGrid cols={3}>
            <Field label="Source attribute">
              <Input inputSize="sm" mono value={p.source} onChange={(e) => set({ source: e.target.value })} placeholder="http.status_code" disabled={ro} />
            </Field>
            <Field label="Target attribute">
              <Input inputSize="sm" mono value={p.target} onChange={(e) => set({ target: e.target.value })} placeholder="http.status_text" disabled={ro} />
            </Field>
            <Field label="Default value" hint="When no entry matches.">
              <Input inputSize="sm" mono value={p.defaultValue ?? ''} onChange={(e) => set({ defaultValue: e.target.value || undefined })} placeholder="(leave unset)" disabled={ro} />
            </Field>
          </FormGrid>
          <Field label="Table">
            {ro ? (
              <ReadOnlyList items={Object.entries(p.table).map(([k, v]) => `${k} → ${v}`)} />
            ) : (
              <KeyValueEditor value={p.table} onChange={(table) => set({ table })} keyPlaceholder="source value" valuePlaceholder="target value" addLabel="Add entry" />
            )}
          </Field>
          <Checkbox checked={Boolean(p.caseInsensitive)} onChange={(v) => set({ caseInsensitive: v || undefined })} label="Case-insensitive keys" disabled={ro} />
        </div>
      );
    }
    case 'url_parser':
    case 'user_agent_parser': {
      const url = p.type === 'url_parser';
      return (
        <FormGrid>
          <Field label="Source attribute">
            <PathInput value={p.source} onChange={(source) => onChange({ ...p, source })} placeholder={url ? 'http.url' : 'http.useragent'} disabled={ro} />
          </Field>
          <Field label="Target attribute">
            <PathInput value={p.target} onChange={(target) => onChange({ ...p, target })} placeholder={url ? 'http.url_details' : 'http.useragent_details'} disabled={ro} />
          </Field>
        </FormGrid>
      );
    }
    case 'exclusion': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      return (
        <FormGrid>
          <Field label="Exclude logs matching" hint="Empty: every log that reaches this processor.">
            <QueryInput value={p.query ?? ''} onChange={(query) => set({ query })} placeholder="status:debug" disabled={ro} />
          </Field>
          <Field label="Keep a sample" hint="Kept logs are chosen by trace id (whole traces kept or dropped), else by content.">
            <NumberInput value={Math.round((p.rate ?? 0) * 1000) / 10} onChange={(v) => set({ rate: Math.min(100, Math.max(0, v ?? 0)) / 100 })} min={0} max={100} step={1} suffix="%" disabled={ro} inputSize="sm" />
          </Field>
        </FormGrid>
      );
    }
    case 'redact': {
      const set = (patch: Partial<typeof p>) => onChange({ ...p, ...patch });
      const presets = new Set(p.presets ?? []);
      return (
        <div className="space-y-3">
          <Field label="Built-in detectors">
            <div className="grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2">
              {REDACT_PRESETS.map((preset) => (
                <Checkbox
                  key={preset}
                  checked={presets.has(preset)}
                  onChange={(v) => set({ presets: REDACT_PRESETS.filter((x) => (x === preset ? v : presets.has(x))) })}
                  label={REDACT_PRESET_LABELS[preset]}
                  disabled={ro}
                />
              ))}
            </div>
          </Field>
          <Field label="Custom patterns" hint="Regular expressions, one per line.">
            <LinesInput value={p.patterns} onChange={(patterns) => set({ patterns })} rows={2} placeholder={'ssn=\\d{3}-\\d{2}-\\d{4}'} disabled={ro} />
          </Field>
          <FormGrid>
            <Field label="Replacement">
              <Input inputSize="sm" mono value={p.replacement ?? ''} onChange={(e) => set({ replacement: e.target.value || undefined })} placeholder="[REDACTED]" disabled={ro} />
            </Field>
            <Sources label="Only in" value={p.sources} onChange={(sources) => set({ sources: sources.length ? sources : undefined })} disabled={ro} hint="“message” and/or attribute paths. Empty: the message and every string attribute." />
          </FormGrid>
        </div>
      );
    }
    case 'add_tag':
      return (
        <div className="space-y-3">
          <Field label="Tags">
            {ro ? (
              <ReadOnlyList items={Object.entries(p.tags).map(([k, v]) => `${k}:${v}`)} />
            ) : (
              <KeyValueEditor value={p.tags} onChange={(tags) => onChange({ ...p, tags })} keyPlaceholder="team" valuePlaceholder="payments" addLabel="Add tag" />
            )}
          </Field>
          <Checkbox checked={Boolean(p.override)} onChange={(v) => onChange({ ...p, override: v || undefined })} label="Replace existing tags with the same key" disabled={ro} />
        </div>
      );
    case 'set_attribute': {
      const asText = Object.fromEntries(Object.entries(p.attributes).map(([k, v]) => [k, v === null ? 'null' : String(v)]));
      return (
        <div className="space-y-3">
          <Field label="Attributes" hint="Numbers, true/false and null are stored with their type.">
            {ro ? (
              <ReadOnlyList items={Object.entries(asText).map(([k, v]) => `${k} = ${v}`)} />
            ) : (
              <KeyValueEditor
                value={asText}
                onChange={(attrs) => onChange({ ...p, attributes: Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, typedValue(v)])) })}
                keyPlaceholder="deployment.region"
                valuePlaceholder="eu-west-1"
                addLabel="Add attribute"
              />
            )}
          </Field>
          <Checkbox checked={Boolean(p.override)} onChange={(v) => onChange({ ...p, override: v || undefined })} label="Replace existing attributes" disabled={ro} />
        </div>
      );
    }
  }
}

const GROK_NAMES = Object.keys(GROK_PATTERNS);

function GrokPatternHelp() {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-[11px] text-zinc-500">
      <button type="button" onClick={() => setOpen((o) => !o)} className="cursor-pointer text-accent-300 hover:text-accent-200">
        {open ? 'Hide' : 'Show'} the {GROK_NAMES.length} built-in patterns
      </button>
      {open && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {GROK_NAMES.map((n) => (
            <span key={n} title={GROK_PATTERNS[n]} className="cursor-help rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-zinc-300">
              {n}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

