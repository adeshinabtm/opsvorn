// Explorer state: kept in the URL so views can be shared, bookmarked and linked to (`/metrics?q=…`).
//
//   q=<expr>                 one query row (named a); other areas link here with just ?q=
//   q=b=<expr>               a named row (written for every row once names are not a, b, c… in order)
//   f=<formula>&fa=<alias>   formula rows (fa is written only when some formula has an alias)
//   hide=a,f1                rows evaluated but not drawn
//   viz=area|bars, stack=1   chart type
//   t=1h | from=…&to=…       time range (owned by useTimeRange)
import type { MetricFormula, MetricQueryRequest } from '@shared/metrics';
import {
  formatMetricExpr,
  tryParseMetricExpression,
  type MetricExpr,
  type ParseResult,
} from '@shared/metrics-query';

export type Viz = 'line' | 'area' | 'bars';

export interface QueryRow {
  name: string;
  text: string;
}

export interface FormulaRow {
  expression: string;
  alias: string;
}

export interface ExplorerState {
  queries: QueryRow[];
  formulas: FormulaRow[];
  hidden: string[];
  viz: Viz;
  stacked: boolean;
}

export const MAX_QUERY_ROWS = 10;
export const MAX_FORMULA_ROWS = 10;

const NAME_PREFIX = /^([a-z][a-z0-9_]{0,20})=([\s\S]*)$/;
const LETTERS = 'abcdefghijklmnoprstuvwxyz'; // no "q": the API reserves it for inline expressions

export function nextQueryName(taken: Iterable<string>): string {
  const used = new Set(taken);
  for (const l of LETTERS) if (!used.has(l)) return l;
  for (let i = 1; ; i++) if (!used.has(`a${i}`)) return `a${i}`;
}

export const formulaName = (index: number) => `f${index + 1}`;

export function readExplorerState(params: URLSearchParams): ExplorerState {
  const raw = params.getAll('q').map((v) => {
    const m = NAME_PREFIX.exec(v);
    return m && m[1] !== 'q' && !/^f\d+$/.test(m[1]) ? { name: m[1], text: m[2] } : { name: null as string | null, text: v };
  });
  const taken = new Set<string>();
  const named = raw.map((r) => {
    if (r.name && !taken.has(r.name)) {
      taken.add(r.name);
      return r;
    }
    return { ...r, name: null };
  });
  const queries: QueryRow[] = named.slice(0, MAX_QUERY_ROWS).map((r) => {
    const name = r.name ?? nextQueryName(taken);
    taken.add(name);
    return { name, text: r.text };
  });
  const aliases = params.getAll('fa');
  const formulas = params
    .getAll('f')
    .slice(0, MAX_FORMULA_ROWS)
    .map((expression, i) => ({ expression, alias: aliases[i] ?? '' }));
  const hidden = (params.get('hide') ?? '').split(',').filter(Boolean);
  const viz = params.get('viz');
  return {
    queries: queries.length ? queries : [{ name: 'a', text: '' }],
    formulas,
    hidden,
    viz: viz === 'area' || viz === 'bars' ? viz : 'line',
    stacked: params.get('stack') === '1',
  };
}

/** Writes explorer state into a copy of `prev`, leaving other parameters (time range…) alone. */
export function writeExplorerState(prev: URLSearchParams, s: ExplorerState): URLSearchParams {
  const next = new URLSearchParams(prev);
  for (const k of ['q', 'f', 'fa', 'hide', 'viz', 'stack']) next.delete(k);
  const sequential = s.queries.every((q, i) => q.name === LETTERS[i]);
  const onlyEmpty = s.queries.length === 1 && !s.queries[0].text && s.formulas.length === 0;
  if (!onlyEmpty) for (const q of s.queries) next.append('q', sequential ? q.text : `${q.name}=${q.text}`);
  for (const f of s.formulas) next.append('f', f.expression);
  if (s.formulas.some((f) => f.alias.trim())) for (const f of s.formulas) next.append('fa', f.alias);
  const names = new Set([...s.queries.map((q) => q.name), ...s.formulas.map((_, i) => formulaName(i))]);
  const hidden = s.hidden.filter((h) => names.has(h));
  if (hidden.length) next.set('hide', hidden.join(','));
  if (s.viz !== 'line') next.set('viz', s.viz);
  if (s.stacked) next.set('stack', '1');
  return next;
}

/** The link other areas use to open an expression in the explorer. */
export function explorerLink(expression: string, extra?: Record<string, string>): string {
  const p = new URLSearchParams({ q: expression, ...extra });
  return `/metrics?${p.toString()}`;
}

// ---------------------------------------------------------------- validation & request

export interface CompiledExplorer {
  /** Parse result per query row (null when the row is empty). */
  queries: Record<string, ParseResult | null>;
  /** Parse result per formula row, against the valid queries. */
  formulas: Array<ParseResult | null>;
  /** null when there is nothing valid to run. */
  request: Omit<MetricQueryRequest, 'from' | 'to'> | null;
  /** API output name → explorer row name (formulas are renumbered when invalid ones are skipped). */
  outputName: Record<string, string>;
}

export function compileExplorer(s: ExplorerState): CompiledExplorer {
  const queries: Record<string, ParseResult | null> = {};
  const valid: QueryRow[] = [];
  for (const q of s.queries) {
    const r = q.text.trim() ? tryParseMetricExpression(q.text) : null;
    queries[q.name] = r;
    if (r?.ok) valid.push(q);
  }
  const refs = valid.map((q) => q.name);
  const outputName: Record<string, string> = Object.fromEntries(refs.map((n) => [n, n]));
  const sent: MetricFormula[] = [];
  const hidden = new Set(s.hidden);
  const sentHidden = refs.filter((n) => hidden.has(n));
  const formulas = s.formulas.map((f, i) => {
    if (!f.expression.trim()) return null;
    const r = tryParseMetricExpression(f.expression, { refs, formula: true });
    if (r.ok) {
      const apiName = formulaName(sent.length);
      sent.push({ expression: f.expression, alias: f.alias.trim() || null });
      outputName[apiName] = formulaName(i);
      if (hidden.has(formulaName(i))) sentHidden.push(apiName);
    }
    return r;
  });
  const request =
    valid.length || sent.length
      ? {
          queries: Object.fromEntries(valid.map((q) => [q.name, q.text])),
          ...(sent.length ? { formulas: sent } : {}),
          ...(sentHidden.length ? { hidden: sentHidden } : {}),
        }
      : null;
  return { queries, formulas, request, outputName };
}

/**
 * A single self-contained expression for a row: formulas get their query references replaced by
 * the queries themselves, so the result can be pasted into a monitor or dashboard widget.
 */
export function inlineExpression(s: ExplorerState, rowName: string): string | null {
  const byName = new Map<string, MetricExpr>();
  for (const q of s.queries) {
    const r = q.text.trim() ? tryParseMetricExpression(q.text) : null;
    if (r?.ok) byName.set(q.name, r.expr);
  }
  const fi = s.formulas.findIndex((_, i) => formulaName(i) === rowName);
  if (fi < 0) {
    const e = byName.get(rowName);
    return e ? formatMetricExpr(e) : null;
  }
  const r = tryParseMetricExpression(s.formulas[fi].expression, { refs: [...byName.keys()], formula: true });
  if (!r.ok) return null;
  const substitute = (e: MetricExpr): MetricExpr => {
    switch (e.type) {
      case 'ref':
        return byName.get(e.name) ?? e;
      case 'neg':
        return { ...e, arg: substitute(e.arg) };
      case 'binary':
        return { ...e, left: substitute(e.left), right: substitute(e.right) };
      case 'call':
        return { ...e, arg: substitute(e.arg) };
      default:
        return e;
    }
  };
  return formatMetricExpr(substitute(r.expr));
}
