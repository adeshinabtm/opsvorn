// Ad-hoc comparison behind the trace explorer's "Analyze" drawer: which attribute values distinguish
// the selected spans (errors, slow requests, a status code …) from the others.
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import type { AnalyzeRequest, AnalyzeResponse, AnalyzeSet } from '../../shared/insights';
import { andSearch, formatSearch, tryParseSearch, type SearchNode } from '../../shared/search';
import type { SpanSet } from './detectors';
import { analyzeSpanSets } from './rootcause';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_RANGE = 7 * DAY;

/** Conditions that describe "the problem"; the default baseline is the same query without them. */
const PROBLEM_FIELDS = new Set([
  'status',
  'duration',
  '@duration',
  'duration_ms',
  'http.status_code',
  '@http.status_code',
  '@http.response.status_code',
  'error_fingerprint',
  'error.fingerprint',
  '@error.fingerprint',
]);
const DURATION_FIELDS = new Set(['duration', '@duration', 'duration_ms']);

function problemFields(n: SearchNode, out: Set<string>): boolean {
  switch (n.type) {
    case 'term':
    case 'compare':
    case 'range':
    case 'exists': {
      const f = n.field.toLowerCase();
      if (!PROBLEM_FIELDS.has(f)) return false;
      out.add(f);
      return true;
    }
    case 'not':
      return problemFields(n.child, out);
    case 'or':
      return n.children.length > 0 && n.children.every((c) => problemFields(c, out));
    default:
      return false;
  }
}

function parse(query: string, what: string): SearchNode {
  const parsed = tryParseSearch(query.trim() || '*');
  if (parsed.error) throw badRequest(`Invalid ${what} query: ${parsed.error.message}`);
  return parsed.node;
}

/** Splits a query into its top-level "problem" conditions and the rest. */
export function splitSelection(query: string): { rest: SearchNode; problem: SearchNode[]; fields: Set<string> } {
  const node = parse(query, 'selection');
  const children = node.type === 'and' ? node.children : [node];
  const fields = new Set<string>();
  const problem: SearchNode[] = [];
  const rest: SearchNode[] = [];
  for (const c of children) {
    const f = new Set<string>();
    if (problemFields(c, f)) {
      problem.push(c);
      for (const x of f) fields.add(x);
    } else rest.push(c);
  }
  return { rest: andSearch(...rest), problem, fields };
}

export function spanLabels(fields: Set<string>, problem: SearchNode[]): [string, string] {
  const errorOnly = problem.every((p) => p.type === 'term' && p.field.toLowerCase() === 'status' && p.value.toLowerCase() === 'error');
  if (problem.length && errorOnly) return ['error spans', 'non-error spans'];
  if ([...fields].every((f) => DURATION_FIELDS.has(f))) return ['slow spans', 'faster spans'];
  return ['selected spans', 'other spans'];
}

export function formatSpan(ms: number): string {
  if (ms < 2 * HOUR) return `${Math.max(1, Math.round(ms / MINUTE))} min`;
  if (ms < 2 * DAY) return `${Math.round(ms / HOUR)} h`;
  return `${Math.round(ms / DAY)} days`;
}

function checkRange(from: number, to: number, what: string): void {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw badRequest(`The ${what} range is empty`);
  if (to - from > MAX_RANGE) throw badRequest(`The ${what} range is longer than 7 days`);
}

/**
 * Compares a span selection with a baseline. Without an explicit baseline: the same query without
 * its status/duration/status-code conditions (e.g. "status:error" → the non-error spans) over the
 * same range, or, when there is nothing to strip, the same query over the preceding window.
 */
export async function analyzeSpans(ctx: Ctx, req: AnalyzeRequest): Promise<AnalyzeResponse> {
  const t0 = performance.now();
  const sel = req.selection;
  checkRange(sel.from, sel.to, 'selection');
  const selQuery = formatSearch(parse(sel.query ?? '', 'selection'));
  const entryOnly = sel.entryOnly ?? false;
  const selection: SpanSet = { query: selQuery, from: sel.from, to: sel.to, entryOnly, label: 'selection' };
  let baseline: SpanSet;
  if (req.baseline) {
    const b = req.baseline;
    const from = b.from ?? sel.from;
    const to = b.to ?? sel.to;
    checkRange(from, to, 'baseline');
    baseline = { query: formatSearch(parse(b.query ?? sel.query ?? '', 'baseline')), from, to, entryOnly, label: 'baseline' };
  } else {
    const split = splitSelection(sel.query ?? '');
    if (split.problem.length) {
      const [selLabel, baseLabel] = spanLabels(split.fields, split.problem);
      selection.label = selLabel;
      const query = formatSearch(andSearch(split.rest, { type: 'not', child: andSearch(...split.problem) }));
      baseline = { query, from: sel.from, to: sel.to, entryOnly, label: baseLabel };
    } else {
      const len = sel.to - sel.from;
      baseline = { query: selQuery, from: sel.from - len, to: sel.from, entryOnly, label: `previous ${formatSpan(len)}` };
    }
  }
  const res = await analyzeSpanSets(ctx, selection, [baseline], { minBaseline: 1 });
  const set = (s: SpanSet, count: number, analyzed: number): AnalyzeSet => ({ query: s.query, from: s.from, to: s.to, count, analyzed, label: s.label });
  return {
    dimensions: res.dimensions,
    selection: set(selection, res.selection.count, res.selection.records.length),
    baseline: set(baseline, res.baseline.count, res.baseline.records.length),
    tookMs: Math.round(performance.now() - t0),
  };
}
