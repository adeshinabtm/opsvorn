import { andSearch, formatSearch, parseDurationMs, tryParseSearch, type SearchNode } from '@shared/search';

const DURATION_FIELDS = new Set(['@duration', 'duration']);

function topLevel(query: string): SearchNode[] | null {
  const { node } = tryParseSearch(query.trim());
  if (!node) return null;
  if (node.type === 'and') return node.children;
  return node.type === 'all' ? [] : [node];
}

const isDurationNode = (n: SearchNode) => (n.type === 'range' || n.type === 'compare') && DURATION_FIELDS.has(n.field);

/** The duration bounds (ms) a query requires at its top level, for prefilling the facet inputs. */
export function durationBounds(query: string): { min: number | null; max: number | null } {
  let min: number | null = null;
  let max: number | null = null;
  for (const n of topLevel(query) ?? []) {
    if (n.type === 'range' && DURATION_FIELDS.has(n.field)) {
      if (n.from !== null) min = parseDurationMs(n.from);
      if (n.to !== null) max = parseDurationMs(n.to);
    } else if (n.type === 'compare' && DURATION_FIELDS.has(n.field)) {
      if (n.op === '>' || n.op === '>=') min = parseDurationMs(n.value);
      else max = parseDurationMs(n.value);
    }
  }
  return { min, max };
}

/** A duration bound for the search language ("12.5ms", "1.2s"), rounded to 3 significant digits. */
export function durationLiteral(ms: number): string {
  if (ms >= 1000) return `${Number((ms / 1000).toPrecision(3))}s`;
  if (ms > 0 && ms < 1) return `${Number((ms * 1000).toPrecision(3))}us`;
  return `${Number(ms.toPrecision(3))}ms`;
}

/** Replaces the top-level duration filter of a query (null bounds are open; both null removes it). */
export function setDurationFilter(query: string, min: number | null, max: number | null): string {
  const parts = topLevel(query);
  const range: SearchNode | null =
    min === null && max === null
      ? null
      : { type: 'range', field: '@duration', from: min === null ? null : durationLiteral(min), to: max === null ? null : durationLiteral(max), fromInclusive: true, toInclusive: true };
  if (!parts) return range ? `${query.trim()} ${formatSearch(range)}`.trim() : query;
  const kept = parts.filter((n) => !isDurationNode(n));
  if (range) kept.push(range);
  const out = andSearch(...kept);
  return out.type === 'all' ? '' : formatSearch(out);
}
