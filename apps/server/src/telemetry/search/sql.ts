// Compiles a parsed search (shared/search.ts) into a SQL condition. Every user-supplied value is
// bound as a parameter; only fixed operators and patterns are inlined.
import { sql, type SQL } from 'drizzle-orm';
import {
  type CompareOp,
  globToLike,
  escapeLike,
  parseDurationMs,
  parseNumber,
  SQL_NUMBER_PATTERN,
  type SearchNode,
} from '../../shared/search';

export interface SqlSearchField {
  sql: SQL;
  /**
   * text: compared as strings (numeric-looking values also compare numerically).
   * number / duration_ms: numeric columns ("duration_ms" accepts "1.5s", "250ms"…).
   * timestamp: timestamptz columns, compared with ISO dates or epoch milliseconds.
   */
  type: 'text' | 'number' | 'duration_ms' | 'timestamp' | 'boolean';
  /** Values in this column are always lowercase, so query values are lowercased. */
  lowercase?: boolean;
}

export interface SqlSearchSchema {
  /** Reserved fields by name; may include "@"-prefixed aliases such as "@duration". */
  fields: Record<string, SqlSearchField>;
  /** jsonb object of string tags; other bare field names are looked up here. */
  tags?: SQL;
  /** jsonb columns searched for `@attribute` paths, in order (flat "a.b" keys or nested objects). */
  attributes: SQL[];
  /**
   * Free text: word and phrase terms use the tsvector when present; wildcard terms (and all
   * terms without a tsvector) use ILIKE over the columns.
   */
  text: { tsvector?: SQL; columns: SQL[] };
  /** Compare the values of text fields regardless of case. */
  ignoreCase?: boolean;
}

const OPS: Record<CompareOp, SQL> = { '>': sql.raw('>'), '>=': sql.raw('>='), '<': sql.raw('<'), '<=': sql.raw('<=') };
const FALSE = sql`false`;
const TRUE = sql`true`;
const NUMBER_PATTERN = sql.raw(`'${SQL_NUMBER_PATTERN}'`);

/** Postgres text[] literal for a jsonb path, e.g. {"http","status_code"}. */
function pathLiteral(path: string): string {
  return `{${path.split('.').map((p) => `"${p.replace(/["\\]/g, '\\$&')}"`).join(',')}}`;
}

/** A text expression cast to double precision when it looks numeric, otherwise NULL. */
function numeric(expr: SQL): SQL {
  return sql`(case when ${expr} ~ ${NUMBER_PATTERN} then (${expr})::double precision end)`;
}

function parseTimestamp(value: string): Date | null {
  const n = parseNumber(value);
  const d = n !== null ? new Date(n) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

interface Resolved {
  expr: SQL;
  type: SqlSearchField['type'];
  lowercase: boolean;
  /** The value as JSON, where it may be a list. */
  json?: SQL;
}

function resolve(schema: SqlSearchSchema, field: string): Resolved {
  const r = lookUp(schema, field);
  return schema.ignoreCase && r.type === 'text' && !r.lowercase ? { ...r, expr: sql`lower(${r.expr})`, lowercase: true } : r;
}

function lookUp(schema: SqlSearchSchema, field: string): Resolved {
  const known = schema.fields[field] ?? schema.fields[field.toLowerCase()];
  if (known) return { expr: known.sql, type: known.type, lowercase: known.lowercase ?? false };
  if (field.startsWith('@')) {
    const path = field.slice(1);
    const parts: SQL[] = [];
    const json: SQL[] = [];
    for (const col of schema.attributes) {
      parts.push(sql`${col} ->> ${path}::text`);
      json.push(sql`${col} -> ${path}::text`);
      if (!path.includes('.')) continue;
      parts.push(sql`${col} #>> ${pathLiteral(path)}::text[]`);
      json.push(sql`${col} #> ${pathLiteral(path)}::text[]`);
    }
    if (parts.length === 0) return { expr: sql`null::text`, type: 'text', lowercase: false };
    const first = (all: SQL[]) => (all.length === 1 ? sql`(${all[0]!})` : sql`coalesce(${sql.join(all, sql`, `)})`);
    return { expr: first(parts), type: 'text', lowercase: false, json: first(json) };
  }
  if (schema.tags) return { expr: sql`${schema.tags} ->> ${field}::text`, type: 'text', lowercase: false };
  return lookUp(schema, `@${field}`);
}

/** Converts a query value to the column's type, or null when it cannot match. */
function typedValue(r: Resolved, value: string): unknown {
  switch (r.type) {
    case 'number':
      return parseNumber(value);
    case 'duration_ms':
      return parseDurationMs(value);
    case 'timestamp':
      return parseTimestamp(value);
    case 'boolean':
      return /^(true|false)$/i.test(value) ? value.toLowerCase() === 'true' : null;
    case 'text':
      return r.lowercase ? value.toLowerCase() : value;
  }
}

/** A condition on a field. For a list, it is enough that one of its elements meets it. */
function anyOf(r: Resolved, condition: (r: Resolved) => SQL): SQL {
  if (!r.json) return condition(r);
  const item: Resolved = { type: r.type, lowercase: r.lowercase, expr: r.lowercase ? sql`lower(list_item.value)` : sql`list_item.value` };
  return sql`(${condition(r)} or (${r.expr} like '[%' and exists (
    select 1 from jsonb_array_elements_text(case when jsonb_typeof(${r.json}) = 'array' then ${r.json} end) as list_item(value) where ${condition(item)})))`;
}

function compare(r: Resolved, op: CompareOp, value: string): SQL {
  if (r.type === 'text') {
    const n = parseNumber(value);
    if (n !== null) return sql`${numeric(r.expr)} ${OPS[op]} ${n}`;
    return sql`${r.expr} ${OPS[op]} ${typedValue(r, value)}`;
  }
  const v = typedValue(r, value);
  if (v === null || r.type === 'boolean') return FALSE;
  return sql`${r.expr} ${OPS[op]} ${v}`;
}

function term(r: Resolved, value: string, wildcard: boolean): SQL {
  if (wildcard) {
    const pattern = globToLike(r.lowercase ? value.toLowerCase() : value);
    return r.type === 'text' ? sql`${r.expr} ilike ${pattern}` : sql`(${r.expr})::text ilike ${pattern}`;
  }
  if (r.type === 'text') {
    const v = typedValue(r, value) as string;
    const n = parseNumber(value);
    // JSON numbers render as written ("500.0"), so numeric-looking values also match numerically.
    return n === null ? sql`${r.expr} = ${v}` : sql`(${r.expr} = ${v} or ${numeric(r.expr)} = ${n})`;
  }
  const v = typedValue(r, value);
  return v === null ? FALSE : sql`${r.expr} = ${v}`;
}

function text(schema: SqlSearchSchema, value: string, wildcard: boolean): SQL {
  if (!wildcard && schema.text.tsvector && /[\p{L}\p{N}]/u.test(value)) {
    // PostgreSQL reads "/api/orders/7" as one word. The vector also has its parts, so look for those too.
    const parts = value.replace(/[/?&=:#]/g, ' ');
    if (parts === value || !/[\p{L}\p{N}]/u.test(parts)) return sql`${schema.text.tsvector} @@ phraseto_tsquery('simple', ${value})`;
    return sql`${schema.text.tsvector} @@ (phraseto_tsquery('simple', ${value}) || phraseto_tsquery('simple', ${parts}))`;
  }
  if (schema.text.columns.length === 0) return FALSE;
  const pattern = `%${wildcard ? globToLike(value) : escapeLike(value)}%`;
  const parts = schema.text.columns.map((col) => sql`${col} ilike ${pattern}`);
  return parts.length === 1 ? parts[0]! : sql`(${sql.join(parts, sql` or `)})`;
}

/** Compiles a search tree to a SQL boolean expression over the schema's columns. */
export function compileSearchSql(node: SearchNode, schema: SqlSearchSchema): SQL {
  switch (node.type) {
    case 'all':
      return TRUE;
    case 'and':
      return sql`(${sql.join(
        node.children.map((c) => compileSearchSql(c, schema)),
        sql` and `,
      )})`;
    case 'or':
      return sql`(${sql.join(
        node.children.map((c) => compileSearchSql(c, schema)),
        sql` or `,
      )})`;
    case 'not':
      // IS NOT TRUE keeps rows where the inner condition is NULL (e.g. the field is missing).
      return sql`((${compileSearchSql(node.child, schema)}) is not true)`;
    case 'text':
      return text(schema, node.value, node.wildcard);
    case 'term':
      return anyOf(resolve(schema, node.field), (r) => term(r, node.value, node.wildcard));
    case 'compare':
      return anyOf(resolve(schema, node.field), (r) => compare(r, node.op, node.value));
    case 'range': {
      const field = resolve(schema, node.field);
      if (node.from === null && node.to === null) return sql`(${field.expr} is not null)`;
      return anyOf(field, (r) => {
        const parts: SQL[] = [];
        if (node.from !== null) parts.push(compare(r, node.fromInclusive ? '>=' : '>', node.from));
        if (node.to !== null) parts.push(compare(r, node.toInclusive ? '<=' : '<', node.to));
        return sql`(${sql.join(parts, sql` and `)})`;
      });
    }
    case 'exists':
      return sql`(${resolve(schema, node.field).expr} is not null)`;
  }
}
