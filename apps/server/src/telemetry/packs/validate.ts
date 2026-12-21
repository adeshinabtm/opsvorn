// Validates a pack definition the way the owning areas will see it: every dashboard, monitor and
// log pipeline is rendered for each naming scheme the pack supports and checked with the same
// parsers the dashboards, monitors and logs APIs use, and the log samples are run through their
// pipelines. Used by the tests, the validation CLI and custom pack import.
import { parseDashboard } from '../../api/dashboards';
import { createMonitorSchema } from '../../api/monitors';
import { formatZodError, validateConfig } from '../../checks';
import { errorMessage } from '../../lib/util';
import { tryParseMetricExpression, type MetricExpr } from '../../shared/metrics-query';
import type { NamingScheme, PackValidationIssue, PackValidationResult, ResolvedPackOptions } from '../../shared/packs';
import type { NamedQuery } from '../../shared/query';
import { normalizeLog } from '../logs/normalize';
import { compileProcessors, runPipeline } from '../logs/pipelines';
import { compileQuery, readField, type WorkingLog } from '../logs/processors';
import { zPipelineCreate } from '../logs/validation';
import { packSchemes, zPackDefinition, type PackDef, type PackLogsDef } from './model';
import { PackRenderError, renderPack, renderPipeline, type RenderedPack } from './render';

/** Install options that select everything (validation renders every part). */
export function allOptions(def: PackDef, scheme: NamingScheme, scope: Partial<Pick<ResolvedPackOptions, 'env' | 'service' | 'tagFilter'>> = {}): ResolvedPackOptions {
  return {
    scheme,
    env: scope.env ?? null,
    service: scope.service ?? null,
    tagFilter: scope.tagFilter ?? null,
    dashboards: def.dashboards.map((d) => d.key),
    monitors: def.monitors.map((m) => m.key),
    pipelines: true,
    serviceId: null,
    channelIds: [],
    monitorsEnabled: true,
  };
}

/** Metric names a metric expression reads. */
export function metricsIn(text: string): string[] {
  const parsed = tryParseMetricExpression(text);
  if (!parsed.ok) return [];
  const out: string[] = [];
  const walk = (e: MetricExpr) => {
    switch (e.type) {
      case 'query':
        out.push(e.metric);
        break;
      case 'neg':
      case 'call':
        walk(e.arg);
        break;
      case 'binary':
        walk(e.left);
        walk(e.right);
        break;
      default:
        break;
    }
  };
  walk(parsed.expr);
  return out;
}

// ---------------------------------------------------------------- log samples

export interface SampleRun {
  raw: string;
  log: WorkingLog;
  matched: boolean;
  errors: string[];
}

/** Runs a pack's log samples through its pipeline (throws on an invalid pipeline). */
export function runSamples(def: PackDef, l: PackLogsDef, now = Date.now()): SampleRun[] {
  const body = renderPipeline(def, l);
  const parsed = zPipelineCreate.safeParse(body);
  if (!parsed.success) throw new Error(formatZodError(parsed.error));
  const filter = compileQuery(parsed.data.filter);
  const processors = compileProcessors(parsed.data.processors);
  return l.samples.map((s) => {
    const input = typeof s === 'string' ? { message: s } : s;
    const { log } = normalizeLog({ ...input, source: l.source }, now);
    const matched = filter ? filter(log) : true;
    const errors: string[] = [];
    if (matched) {
      const res = runPipeline({ processors }, log);
      for (const e of res.errors) errors.push(`${e.name}: ${e.error}`);
      if (res.dropped) errors.push('The pipeline dropped this sample');
    }
    return { raw: input.message, log, matched, errors };
  });
}

const same = (a: unknown, b: unknown) => (typeof a === 'object' || typeof b === 'object' ? JSON.stringify(a) === JSON.stringify(b) : Object.is(a, b));

// ---------------------------------------------------------------- validation

const SVG_UNSAFE = /<script|<foreignobject|\bon[a-z]+\s*=|javascript:|(?:href|src)\s*=\s*["']?\s*(?:https?:|\/\/|data:)/i;

/** Validates a definition (raw JSON or a parsed PackDef). */
export function validatePack(raw: unknown): PackValidationResult {
  const errors: PackValidationIssue[] = [];
  const warnings: PackValidationIssue[] = [];
  const parsed = zPackDefinition.safeParse(raw);
  if (!parsed.success) {
    for (const i of parsed.error.issues.slice(0, 50)) errors.push({ path: i.path.map(String).join('.') || '(root)', message: i.message });
    return { ok: false, errors, warnings, pack: null };
  }
  const def = parsed.data;
  const err = (path: string, message: string) => errors.push({ path, message });
  const warn = (path: string, message: string) => warnings.push({ path, message });

  const dupes = (list: string[], path: string, what: string) => {
    const seen = new Set<string>();
    for (const v of list) {
      if (seen.has(v)) err(path, `Duplicate ${what} "${v}"`);
      seen.add(v);
    }
  };
  dupes(def.metrics.map((m) => m.name), 'metrics', 'metric');
  dupes(def.dashboards.map((d) => d.key), 'dashboards', 'dashboard key');
  dupes(def.monitors.map((m) => m.key), 'monitors', 'monitor key');
  dupes(def.monitors.map((m) => m.name), 'monitors', 'monitor name');
  dupes(def.logs.map((l) => l.source), 'logs', 'log source');

  if ('svg' in def.logo && (!/^\s*<svg[\s>]/i.test(def.logo.svg) || SVG_UNSAFE.test(def.logo.svg))) {
    err('logo.svg', 'must be a self-contained <svg> without scripts, event handlers or external references');
  }
  def.links.forEach((l, i) => {
    if (!/^https?:\/\//i.test(l.url)) err(`links.${i}.url`, 'must be an http(s) URL');
  });

  if (def.kind === 'tile') {
    if (!def.link) err('link', 'Tiles need an in-app link');
    if (def.metrics.length || def.dashboards.length || def.monitors.length || def.logs.length) err('kind', 'Tiles link to a feature and cannot carry metrics, dashboards, monitors or logs');
    return { ok: errors.length === 0, errors, warnings, pack: summaryOf(def) };
  }
  if (!def.sources.length) warn('sources', 'No setup guide: users will not know how to send this data');
  if (!def.dashboards.length && !def.monitors.length && !def.logs.length) warn('(root)', 'Nothing to install (no dashboards, monitors or log pipelines)');
  if (def.metrics.length && !def.metrics.some((m) => m.key)) warn('metrics', 'No key metric: health uses the first metric');

  // Undeclared metric names pass through unchanged in every scheme.
  const declared = new Set(def.metrics.map((m) => m.name));
  const checkMetrics = (text: string, path: string) => {
    for (const name of metricsIn(text)) if (!declared.has(name)) warn(path, `Undeclared metric ${name}: it is not renamed for other schemes`);
  };
  def.dashboards.forEach((d, di) => {
    d.variables.forEach((v, vi) => {
      if (v.source === 'metrics' && v.metric && !declared.has(v.metric)) warn(`dashboards.${di}.variables.${vi}.metric`, `Undeclared metric ${v.metric}`);
    });
    d.widgets.forEach((w, wi) => {
      const queries = (w.options as { queries?: NamedQuery[] }).queries;
      if (Array.isArray(queries)) queries.forEach((q, qi) => q?.source === 'metrics' && typeof q.query === 'string' && checkMetrics(q.query, `dashboards.${di}.widgets.${wi}.queries.${qi}`));
    });
  });
  def.monitors.forEach((m, mi) => {
    if (m.type !== 'metric') return;
    if (m.query) checkMetrics(m.query, `monitors.${mi}.query`);
    m.queries?.forEach((q, qi) => checkMetrics(q.query, `monitors.${mi}.queries.${qi}`));
  });

  // Render every scheme, with and without an install scope, through the owning areas' parsers.
  const scopes = [{}, { env: 'prod', service: 'checkout', tagFilter: 'team:core' }];
  for (const scheme of packSchemes(def)) {
    for (const scope of scopes) {
      let out: RenderedPack;
      try {
        out = renderPack(def, allOptions(def, scheme, scope));
      } catch (e) {
        err(`render.${scheme}`, e instanceof PackRenderError ? e.message : errorMessage(e));
        continue;
      }
      const scoped = Object.keys(scope).length > 0;
      const where = (path: string) => `${path} (${scheme}${scoped ? ', scoped' : ''})`;
      for (const d of out.dashboards) {
        try {
          parseDashboard(d.body);
        } catch (e) {
          err(where(`dashboards.${d.key}`), errorMessage(e));
        }
        if (d.dropped.length && !scoped) {
          if (scheme === def.canonical) err(where(`dashboards.${d.key}`), `Widgets dropped: ${d.dropped.join(', ')}`);
          else warn(where(`dashboards.${d.key}`), `Not available with ${scheme} metrics: ${d.dropped.join(', ')}`);
        }
      }
      if (!scoped) {
        const renderedKeys = new Set(out.dashboards.map((d) => d.key));
        for (const d of def.dashboards) if (!renderedKeys.has(d.key)) (scheme === def.canonical ? err : warn)(where(`dashboards.${d.key}`), 'Empty in this scheme');
        for (const key of out.skippedMonitors) (scheme === def.canonical ? err : warn)(where(`monitors.${key}`), 'Not available in this scheme');
      }
      for (const m of out.monitors) {
        const res = createMonitorSchema.safeParse(m.body);
        if (!res.success) {
          err(where(`monitors.${m.key}`), formatZodError(res.error));
          continue;
        }
        const cfg = validateConfig(m.body.type, m.body.config);
        if (!cfg.ok) err(where(`monitors.${m.key}`), cfg.error);
      }
    }
  }

  // Pipelines and their samples.
  def.logs.forEach((l, li) => {
    const path = `logs.${li}`;
    let runs: SampleRun[];
    try {
      runs = runSamples(def, l);
    } catch (e) {
      err(path, `Pipeline: ${errorMessage(e)}`);
      return;
    }
    if (!l.samples.length) warn(path, 'No samples: the pipeline is untested');
    for (const tok of badGrokTokens(l.processors)) err(path, `Grok token ${tok} is not recognised, so it is matched literally (casts: int, float, bool, json, string)`);
    runs.forEach((r, si) => {
      if (!r.matched) err(`${path}.samples.${si}`, `Does not match the pipeline filter "${l.filter ?? `source:${l.source}`}"`);
      for (const e of r.errors) err(`${path}.samples.${si}`, e);
    });
    for (const [index, fields] of Object.entries(l.expect ?? {})) {
      const r = runs[Number(index)];
      if (!r) {
        err(`${path}.expect.${index}`, 'No sample with this index');
        continue;
      }
      for (const [field, want] of Object.entries(fields)) {
        const got = readField(r.log, field);
        if (!same(got, want)) err(`${path}.expect.${index}.${field}`, `Expected ${JSON.stringify(want)}, got ${JSON.stringify(got) ?? 'nothing'}`);
      }
    }
  });

  return { ok: errors.length === 0, errors, warnings, pack: summaryOf(def) };
}

const GROK_TOKEN = /^%\{[A-Za-z_][A-Za-z0-9_]*(?::[^:}]+)?(?::(?:int|integer|float|number|bool|boolean|json|string))?\}$/;

/** Grok tokens the grok compiler would leave as literal text (a typo'd cast such as :double). */
function badGrokTokens(processors: unknown): string[] {
  const out: string[] = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== 'object') return;
    const p = v as Record<string, unknown>;
    if (p.type === 'grok') {
      const texts = [...(Array.isArray(p.rules) ? p.rules : []), ...Object.values((p.patterns as Record<string, unknown>) ?? {})];
      for (const t of texts) if (typeof t === 'string') for (const m of t.match(/%\{[^}]*\}/g) ?? []) if (!GROK_TOKEN.test(m)) out.push(m);
    }
    if (Array.isArray(p.processors)) visit(p.processors);
  };
  visit(processors);
  return [...new Set(out)];
}

function summaryOf(def: PackDef): PackValidationResult['pack'] {
  return {
    id: def.id,
    name: def.name,
    version: def.version,
    counts: { metrics: def.metrics.length, dashboards: def.dashboards.length, monitors: def.monitors.length, pipelines: def.logs.length },
  };
}
