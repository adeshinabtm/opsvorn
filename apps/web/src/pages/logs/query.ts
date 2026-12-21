// Query-string helpers for the log explorer: facet selections, numeric ranges and the regular
// expressions used to highlight free-text search terms in log messages.
import { andSearch, formatSearch, globToRegExp, textRegExp, tryParseSearch, type SearchNode } from '@shared/search';

type TermNode = Extract<SearchNode, { type: 'term' }>;

/** Top-level AND-ed parts of a query, or null when it does not parse. */
function topLevel(query: string): SearchNode[] | null {
  const parsed = tryParseSearch(query.trim());
  if (parsed.error) return null;
  const n = parsed.node;
  if (n.type === 'all') return [];
  return n.type === 'and' ? n.children : [n];
}

const literalTerm = (n: SearchNode, field: string): n is TermNode => n.type === 'term' && n.field === field && !n.wildcard;

/** Values of a `field:value` term or an OR group of them (`service:(a OR b)`), else null. */
function termValues(n: SearchNode, field: string): string[] | null {
  if (literalTerm(n, field)) return [n.value];
  if (n.type === 'or' && n.children.length > 0 && n.children.every((c) => literalTerm(c, field))) return n.children.map((c) => (c as TermNode).value);
  return null;
}

const unique = (values: string[]) => [...new Set(values)];

function rebuild(parts: SearchNode[]): string {
  const out = andSearch(...parts);
  return out.type === 'all' ? '' : formatSearch(out);
}

export interface FacetSelection {
  /** Values the query requires (any of them). */
  include: string[];
  /** Values the query excludes. */
  exclude: string[];
}

/** Which values of a facet the query selects at the top level. */
export function facetSelection(query: string, field: string): FacetSelection {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const n of topLevel(query) ?? []) {
    const inc = termValues(n, field);
    if (inc) include.push(...inc);
    else if (n.type === 'not') exclude.push(...(termValues(n.child, field) ?? []));
  }
  return { include: unique(include), exclude: unique(exclude) };
}

/** Replaces a facet's selection: included values are OR-ed, excluded values are each negated. */
export function setFacetSelection(query: string, field: string, sel: FacetSelection): string {
  const term = (value: string): SearchNode => ({ type: 'term', field, value, wildcard: false });
  const additions: SearchNode[] = [];
  const include = unique(sel.include);
  if (include.length === 1) additions.push(term(include[0]!));
  else if (include.length > 1) additions.push({ type: 'or', children: include.map(term) });
  for (const v of unique(sel.exclude)) additions.push({ type: 'not', child: term(v) });
  const parts = topLevel(query);
  if (!parts) return [query.trim(), ...additions.map(formatSearch)].filter(Boolean).join(' ');
  const kept = parts.filter((n) => !termValues(n, field) && !(n.type === 'not' && termValues(n.child, field)));
  return rebuild([...kept, ...additions]);
}

/** Facet value click: adds the value to the facet's OR group, or removes it when already selected. */
export function toggleFacetValue(query: string, field: string, value: string): string {
  const sel = facetSelection(query, field);
  if (sel.include.includes(value)) return setFacetSelection(query, field, { include: sel.include.filter((v) => v !== value), exclude: sel.exclude });
  return setFacetSelection(query, field, { include: [...sel.include, value], exclude: sel.exclude.filter((v) => v !== value) });
}

/** Selects only this value of the facet. */
export function onlyFacetValue(query: string, field: string, value: string): string {
  return setFacetSelection(query, field, { include: [value], exclude: [] });
}

/** Excludes the value (or lifts the exclusion when it is already excluded). */
export function excludeFacetValue(query: string, field: string, value: string): string {
  const sel = facetSelection(query, field);
  if (sel.exclude.includes(value)) return setFacetSelection(query, field, { include: sel.include, exclude: sel.exclude.filter((v) => v !== value) });
  return setFacetSelection(query, field, { include: sel.include.filter((v) => v !== value), exclude: [...sel.exclude, value] });
}

/** Removes every top-level condition on the field. */
export function clearFacet(query: string, field: string): string {
  const parts = topLevel(query);
  if (!parts) return query;
  const touches = (n: SearchNode): boolean =>
    termValues(n, field) !== null || ((n.type === 'range' || n.type === 'compare' || n.type === 'exists') && n.field === field) || (n.type === 'not' && touches(n.child));
  return rebuild(parts.filter((n) => !touches(n)));
}

export interface FacetRange {
  min: string | null;
  max: string | null;
}

/** The numeric range the query applies to a field (`@duration:[100 TO 500]`, `@x:>=5`). */
export function facetRange(query: string, field: string): FacetRange | null {
  let found = null as FacetRange | null;
  for (const n of topLevel(query) ?? []) {
    if (n.type === 'range' && n.field === field) found = { min: n.from ?? found?.min ?? null, max: n.to ?? found?.max ?? null };
    else if (n.type === 'compare' && n.field === field) {
      found = n.op.startsWith('>') ? { min: n.value, max: found?.max ?? null } : { min: found?.min ?? null, max: n.value };
    }
  }
  return found;
}

/** Sets (or with two nulls clears) an inclusive numeric range on a field. */
export function setFacetRange(query: string, field: string, min: number | null, max: number | null): string {
  const parts = topLevel(query);
  const additions: SearchNode[] =
    min === null && max === null
      ? []
      : [{ type: 'range', field, from: min === null ? null : String(min), to: max === null ? null : String(max), fromInclusive: true, toInclusive: true }];
  if (!parts) return [query.trim(), ...additions.map(formatSearch)].filter(Boolean).join(' ');
  const kept = parts.filter((n) => !((n.type === 'range' || n.type === 'compare') && n.field === field));
  return rebuild([...kept, ...additions]);
}

/**
 * Regular expressions matching the free-text terms of a query (not the negated ones), for
 * highlighting. Mirrors the server's word/phrase semantics closely enough for display.
 */
export function highlightPatterns(query: string): RegExp[] {
  const parsed = tryParseSearch(query.trim());
  if (parsed.error) return [];
  const out: RegExp[] = [];
  const add = (value: string, wildcard: boolean) => {
    try {
      if (wildcard) {
        if (!/[^*?]/.test(value)) return;
        const re = globToRegExp(value, true);
        out.push(new RegExp(re.source, 'gi'));
      } else {
        const re = textRegExp(value);
        if (re) out.push(new RegExp(re.source, 'giu'));
      }
    } catch {
      /* not representable as a browser regex; skip highlighting it */
    }
  };
  const walk = (n: SearchNode, negated: boolean) => {
    switch (n.type) {
      case 'and':
      case 'or':
        for (const c of n.children) walk(c, negated);
        break;
      case 'not':
        walk(n.child, !negated);
        break;
      case 'text':
        if (!negated) add(n.value, n.wildcard);
        break;
      case 'term':
        if (!negated && n.field === 'message') add(n.value, n.wildcard);
        break;
      default:
        break;
    }
  };
  walk(parsed.node, false);
  return out.slice(0, 12);
}

/** Match ranges of the patterns in `text`, merged and sorted. */
export function highlightRanges(text: string, patterns: RegExp[], max = 100): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const re of patterns) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const at = m.index ?? 0;
      if (m[0].length > 0) ranges.push([at, at + m[0].length]);
      if (ranges.length >= max) break;
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** Whether a field name can be used in a query as-is (`@http.status_code`, `team`). */
export function isQueryableField(field: string): boolean {
  return /^[A-Za-z_@][\w.\-/@]*$/.test(field) && field !== '@';
}

/** Search field for an attribute path. */
export const attributeField = (path: string) => `@${path}`;
