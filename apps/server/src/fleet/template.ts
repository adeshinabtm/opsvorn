// Configuration templates: `{{ variable }}` and `{{ agent.field }}` substitution, YAML validation
// per configuration kind, and the hashes rollouts and OpAMP compare.
import { createHash } from 'node:crypto';
import { isMap, LineCounter, parseDocument, type Document } from 'yaml';
import type { FleetConfigIssue, FleetConfigKind, FleetValidation } from '../shared/fleet';

export const sha256hex = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');

/** The hash of an empty configuration: OpAMP agents get it when Opsvorn stops managing them. */
export const EMPTY_HASH = sha256hex('');

export const AGENT_FIELDS = ['id', 'name', 'host', 'env', 'version', 'os', 'arch', 'service', 'kind'] as const;
export type AgentField = (typeof AGENT_FIELDS)[number];
export type TemplateAgent = Partial<Record<AgentField, string | null>>;

const EXPR_RE = /\{\{([^{}]*)\}\}/g;
const NAME_RE = /^[A-Za-z_][\w-]*$/;
const AGENT_RE = /^agent\.([A-Za-z_]\w*)$/;

/** Placeholder agent used to validate templates that reference agent fields. */
const SAMPLE_AGENT: Record<AgentField, string> = {
  id: '00000000-0000-0000-0000-000000000000',
  name: 'sample-agent',
  host: 'sample-host',
  env: 'production',
  version: '1.0.0',
  os: 'linux',
  arch: 'amd64',
  service: 'sample-service',
  kind: 'collector',
};

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Agent-supplied values stay on one line so they can't inject YAML structure. */
const clean = (v: string | null | undefined) => (v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/** Variable names a template uses (agent fields excluded), in order of first use. */
export function templateVariables(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(EXPR_RE)) {
    const expr = m[1]!.trim();
    if (NAME_RE.test(expr) && !out.includes(expr)) out.push(expr);
  }
  return out;
}

/** Substitutes variables and agent fields. Unknown names render as empty strings and are listed in `missing`. */
export function renderTemplate(body: string, vars: Record<string, string>, agent: TemplateAgent = {}): { text: string; missing: string[] } {
  const missing: string[] = [];
  const text = body.replace(EXPR_RE, (whole, raw: string) => {
    const expr = raw.trim();
    const am = AGENT_RE.exec(expr);
    if (am) {
      const field = am[1] as AgentField;
      if (!AGENT_FIELDS.includes(field)) {
        missing.push(expr);
        return '';
      }
      return clean(agent[field]);
    }
    if (NAME_RE.test(expr)) {
      if (Object.prototype.hasOwnProperty.call(vars, expr)) return vars[expr]!;
      missing.push(expr);
      return '';
    }
    return whole;
  });
  return { text, missing };
}

/** sha256 of a template and its variables: identifies a configuration version. */
export function versionHash(body: string, vars: Record<string, string>): string {
  const sorted = Object.keys(vars)
    .sort()
    .map((k) => [k, vars[k]]);
  return sha256hex(`${body}\n\u0000${JSON.stringify(sorted)}`);
}

// ------------------------------------------------------------------------------ validation

type Issue = FleetConfigIssue;

function checkExpressions(body: string, vars: Record<string, string>, issues: Issue[]): string[] {
  const used: string[] = [];
  for (const m of body.matchAll(EXPR_RE)) {
    const expr = m[1]!.trim();
    const line = lineAt(body, m.index ?? 0);
    const am = AGENT_RE.exec(expr);
    if (am) {
      if (!AGENT_FIELDS.includes(am[1] as AgentField)) {
        issues.push({ level: 'error', line, message: `Unknown agent field "${am[1]}" (use ${AGENT_FIELDS.map((f) => `agent.${f}`).join(', ')})` });
      }
      continue;
    }
    if (!NAME_RE.test(expr)) {
      issues.push({ level: 'error', line, message: `Invalid template expression "{{${m[1]}}}"` });
      continue;
    }
    if (!used.includes(expr)) used.push(expr);
    if (!Object.prototype.hasOwnProperty.call(vars, expr)) issues.push({ level: 'error', line, message: `Variable "${expr}" is not defined` });
  }
  // A "{{" that never closes is almost always a typo.
  const stripped = body.replace(EXPR_RE, '');
  const open = stripped.indexOf('{{');
  if (open >= 0) issues.push({ level: 'error', line: lineAt(stripped, open), message: 'Unclosed "{{" in template' });
  for (const name of Object.keys(vars)) {
    if (!used.includes(name)) issues.push({ level: 'warning', message: `Variable "${name}" is not used` });
  }
  return used;
}

class Checker {
  constructor(
    private doc: Document,
    private lc: LineCounter,
    public issues: Issue[],
  ) {}

  line(path: Array<string | number>): number | undefined {
    for (let p = path; p.length; p = p.slice(0, -1)) {
      const node = this.doc.getIn(p, true) as { range?: [number, number, number] } | undefined;
      if (node?.range) return this.lc.linePos(node.range[0]).line;
      // Keys of a map: point at the key itself.
      const parent = p.length > 1 ? (this.doc.getIn(p.slice(0, -1), true) as unknown) : this.doc.contents;
      if (isMap(parent)) {
        const pair = parent.items.find((it) => (it.key as { value?: unknown } | null)?.value === p[p.length - 1]);
        const key = pair?.key as { range?: [number, number, number] } | undefined;
        if (key?.range) return this.lc.linePos(key.range[0]).line;
      }
    }
    return undefined;
  }

  add(level: Issue['level'], message: string, path: Array<string | number> = []): void {
    this.issues.push({ level, message, line: path.length ? this.line(path) : undefined, path: path.length ? path.join('.') : undefined });
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const COLLECTOR_SECTIONS = ['receivers', 'processors', 'exporters', 'connectors', 'extensions', 'service'] as const;
const PIPELINE_TYPES = ['traces', 'metrics', 'logs', 'profiles'];
const COMPONENT_ID_RE = /^[A-Za-z][\w-]*(\/[^\s/]+)?$/;

function checkCollector(root: unknown, c: Checker): void {
  if (!isObj(root)) {
    c.add('error', 'A collector configuration must be a YAML mapping');
    return;
  }
  for (const key of Object.keys(root)) {
    if (!(COLLECTOR_SECTIONS as readonly string[]).includes(key)) c.add('warning', `Unknown top-level section "${key}"`, [key]);
  }
  const defined: Record<string, Set<string>> = {};
  for (const section of ['receivers', 'processors', 'exporters', 'connectors', 'extensions']) {
    const v = root[section];
    defined[section] = new Set();
    if (v === undefined || v === null) continue;
    if (!isObj(v)) {
      c.add('error', `"${section}" must be a mapping of component ids`, [section]);
      continue;
    }
    for (const id of Object.keys(v)) {
      if (!COMPONENT_ID_RE.test(id)) c.add('error', `Invalid component id "${id}" (use type or type/name)`, [section, id]);
      defined[section]!.add(id);
    }
  }
  const service = root.service;
  if (!isObj(service)) {
    c.add('error', 'The "service" section is missing; it declares the pipelines', service === undefined ? [] : ['service']);
    return;
  }
  const used = { receivers: new Set<string>(), processors: new Set<string>(), exporters: new Set<string>(), extensions: new Set<string>() };
  const connectorIn = new Set<string>();
  const connectorOut = new Set<string>();
  if (service.extensions !== undefined && service.extensions !== null) {
    if (!Array.isArray(service.extensions)) c.add('error', '"service.extensions" must be a list', ['service', 'extensions']);
    else
      service.extensions.forEach((id, i) => {
        const name = String(id);
        used.extensions.add(name);
        if (!defined.extensions!.has(name)) c.add('error', `Extension "${name}" is enabled but not defined under "extensions"`, ['service', 'extensions', i]);
      });
  }
  const pipelines = service.pipelines;
  if (!isObj(pipelines) || !Object.keys(pipelines).length) {
    c.add('error', '"service.pipelines" must define at least one pipeline', pipelines === undefined ? ['service'] : ['service', 'pipelines']);
  } else {
    for (const [name, p] of Object.entries(pipelines)) {
      const path = ['service', 'pipelines', name];
      const type = name.split('/')[0]!;
      if (!PIPELINE_TYPES.includes(type)) c.add('error', `Unknown pipeline type "${type}" (use ${PIPELINE_TYPES.join(', ')})`, path);
      if (!isObj(p)) {
        c.add('error', `Pipeline "${name}" must be a mapping with receivers and exporters`, path);
        continue;
      }
      for (const role of ['receivers', 'processors', 'exporters'] as const) {
        const list = p[role];
        if (list === undefined || list === null) {
          if (role !== 'processors') c.add('error', `Pipeline "${name}" has no ${role}`, path);
          continue;
        }
        if (!Array.isArray(list)) {
          c.add('error', `"${role}" of pipeline "${name}" must be a list`, [...path, role]);
          continue;
        }
        if (!list.length && role !== 'processors') c.add('error', `Pipeline "${name}" has no ${role}`, [...path, role]);
        list.forEach((raw, i) => {
          const id = String(raw);
          const at = [...path, role, i];
          if (role === 'processors') {
            used.processors.add(id);
            if (!defined.processors!.has(id)) c.add('error', `Processor "${id}" used by pipeline "${name}" is not defined`, at);
            return;
          }
          const isConnector = defined.connectors!.has(id);
          if (isConnector) (role === 'receivers' ? connectorOut : connectorIn).add(id);
          else if (!defined[role]!.has(id)) {
            c.add('error', `${role === 'receivers' ? 'Receiver' : 'Exporter'} "${id}" used by pipeline "${name}" is not defined`, at);
          }
          used[role].add(id);
        });
      }
    }
  }
  const labels = { receivers: 'Receiver', processors: 'Processor', exporters: 'Exporter', extensions: 'Extension' } as const;
  for (const section of ['receivers', 'processors', 'exporters', 'extensions'] as const) {
    for (const id of defined[section]!) {
      if (!used[section].has(id)) c.add('warning', `${labels[section]} "${id}" is defined but not used`, [section, id]);
    }
  }
  for (const id of defined.connectors!) {
    if (!connectorIn.has(id) || !connectorOut.has(id)) {
      c.add('warning', `Connector "${id}" must be an exporter of one pipeline and a receiver of another`, ['connectors', id]);
    }
  }
}

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

function checkSdk(root: unknown, c: Checker): void {
  if (root === null || root === undefined) return;
  if (!isObj(root)) {
    c.add('error', 'SDK settings must be a YAML mapping');
    return;
  }
  for (const [key, v] of Object.entries(root)) {
    if (key === 'sampling_rate') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) c.add('error', '"sampling_rate" must be a number between 0 and 1', [key]);
    } else if (key === 'log_level') {
      if (!LOG_LEVELS.includes(String(v))) c.add('error', `"log_level" must be one of ${LOG_LEVELS.join(', ')}`, [key]);
    } else if (key === 'toggles') {
      if (!isObj(v)) c.add('error', '"toggles" must be a mapping of names to true or false', [key]);
      else
        for (const [name, flag] of Object.entries(v)) {
          if (typeof flag !== 'boolean') c.add('error', `Toggle "${name}" must be true or false`, [key, name]);
        }
    } else c.add('warning', `Unknown SDK setting "${key}" (SDKs read sampling_rate, log_level and toggles)`, [key]);
  }
}

function checkRunner(root: unknown, c: Checker): void {
  if (root === null || root === undefined) return;
  if (!isObj(root)) {
    c.add('error', 'Runner settings must be a YAML mapping');
    return;
  }
  for (const [key, v] of Object.entries(root)) {
    if (key === 'concurrency') {
      if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 256) c.add('error', '"concurrency" must be a whole number between 1 and 256', [key]);
    } else if (key === 'poll_interval_seconds') {
      if (typeof v !== 'number' || v < 1 || v > 3600) c.add('error', '"poll_interval_seconds" must be between 1 and 3600', [key]);
    } else if (key === 'log_level') {
      if (!LOG_LEVELS.includes(String(v))) c.add('error', `"log_level" must be one of ${LOG_LEVELS.join(', ')}`, [key]);
    } else if (key === 'browser') {
      if (typeof v !== 'boolean' && !isObj(v)) c.add('error', '"browser" must be true, false or a mapping of browser options', [key]);
    } else if (key === 'labels') {
      if (!isObj(v)) c.add('error', '"labels" must be a mapping of names to values', [key]);
    } else c.add('warning', `Unknown runner setting "${key}"`, [key]);
  }
}

/** Parses rendered YAML; parse errors carry the line where they occur. */
export function parseRendered(text: string): { doc: Document; lc: LineCounter; issues: Issue[] } {
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc, uniqueKeys: true });
  const issues: Issue[] = [];
  for (const e of doc.errors) issues.push({ level: 'error', message: e.message.split('\n')[0]!.replace(/ at line \d+, column \d+:?$/, ''), line: e.linePos?.[0]?.line });
  for (const w of doc.warnings) issues.push({ level: 'warning', message: w.message.split('\n')[0]!.replace(/ at line \d+, column \d+:?$/, ''), line: w.linePos?.[0]?.line });
  return { doc, lc, issues };
}

/** Validates a template: expressions, YAML syntax, then the structure of its kind. */
export function validateTemplate(kind: FleetConfigKind, body: string, vars: Record<string, string>): FleetValidation {
  const issues: Issue[] = [];
  if (!body.trim()) {
    issues.push({ level: 'error', message: 'The configuration is empty' });
    return { valid: false, issues, variables: [] };
  }
  const variables = checkExpressions(body, vars, issues);
  const placeholders = Object.fromEntries(variables.map((v) => [v, vars[v] ?? 'placeholder']));
  const { text } = renderTemplate(body, { ...placeholders, ...vars }, SAMPLE_AGENT);
  const parsed = parseRendered(text);
  issues.push(...parsed.issues);
  if (!parsed.doc.errors.length) {
    const checker = new Checker(parsed.doc, parsed.lc, issues);
    const root = parsed.doc.toJS({ maxAliasCount: 100 }) as unknown;
    if (kind === 'collector') checkCollector(root, checker);
    else if (kind === 'sdk') checkSdk(root, checker);
    else checkRunner(root, checker);
  }
  issues.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1));
  return { valid: !issues.some((i) => i.level === 'error'), issues, variables };
}

/** Parses a rendered SDK configuration into its settings (invalid values are dropped). */
export function sdkSettings(text: string): { samplingRate?: number; logLevel?: 'debug' | 'info' | 'warn' | 'error'; toggles: Record<string, boolean> } {
  const out: { samplingRate?: number; logLevel?: 'debug' | 'info' | 'warn' | 'error'; toggles: Record<string, boolean> } = { toggles: {} };
  let root: unknown;
  try {
    root = parseDocument(text).toJS({ maxAliasCount: 100 });
  } catch {
    return out;
  }
  if (!isObj(root)) return out;
  const rate = root.sampling_rate;
  if (typeof rate === 'number' && rate >= 0 && rate <= 1) out.samplingRate = rate;
  if (LOG_LEVELS.includes(String(root.log_level))) out.logLevel = root.log_level as 'debug' | 'info' | 'warn' | 'error';
  if (isObj(root.toggles)) for (const [k, v] of Object.entries(root.toggles)) if (typeof v === 'boolean') out.toggles[k] = v;
  return out;
}

