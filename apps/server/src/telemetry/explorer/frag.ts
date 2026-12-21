// SQL fragments for the explorer compiler. A fragment is a list of chunks: trusted SQL text written
// in this directory, bound values (always sent as query parameters) and drizzle SQL from other
// modules (incident visibility). User input can only enter a fragment as a bound value: `q` accepts
// no plain strings as interpolations, and `raw` refuses text that could end or comment out a
// statement.
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SqlError } from './lexer';

/** A bound value. Mutable so that computed tables can be filled in after compilation. */
export class Param {
  constructor(public v: string) {}
}

type Chunk = string | Param | SQL;

export class Frag {
  constructor(readonly chunks: readonly Chunk[]) {}
}

export type FragPart = Frag | Param | SQL;

const UNSAFE_RAW = /;|--|\/\*|\*\/|\$|\0|\\/;

function trusted(text: string): string {
  if (UNSAFE_RAW.test(text)) throw new Error(`Refusing unsafe SQL text: ${text.slice(0, 80)}`);
  return text;
}

function pushPart(out: Chunk[], part: FragPart): void {
  if (part instanceof Frag) out.push(...part.chunks);
  else if (part instanceof Param) out.push(part);
  else if (part && typeof part === 'object' && 'queryChunks' in part) out.push(part);
  else throw new Error('Only fragments, parameters and drizzle SQL can be interpolated');
}

/** Template tag for trusted SQL text with fragment, parameter or drizzle SQL interpolations. */
export function q(strings: TemplateStringsArray, ...parts: FragPart[]): Frag {
  const out: Chunk[] = [];
  strings.forEach((s, i) => {
    if (s) out.push(trusted(s));
    if (i < parts.length) pushPart(out, parts[i]!);
  });
  return new Frag(out);
}

/** Trusted SQL text produced by this module (catalog constants, internal aliases, type names). */
export function raw(text: string): Frag {
  return new Frag([trusted(text)]);
}

export const EMPTY = new Frag([]);

/** A quoted internal identifier. Internal names are lower-case ASCII; anything else is a bug. */
export function ident(name: string): Frag {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`Invalid internal identifier: ${name}`);
  return new Frag([`"${name}"`]);
}

export function join(parts: readonly FragPart[], sep: string): Frag {
  const out: Chunk[] = [];
  const s = trusted(sep);
  parts.forEach((p, i) => {
    if (i && s) out.push(s);
    pushPart(out, p);
  });
  return new Frag(out);
}

/** A bound text value: `($n::text)`. */
export function textParam(value: string): Frag {
  return q`(${new Param(value)}::text)`;
}

export interface Rendered {
  text: string;
  params: unknown[];
}

const dialect = new PgDialect();

/** PostgreSQL's limit is 65,535 bound values; stay well below it. */
export const MAX_PARAMS = 32_767;
const UNSAFE_TEXT = /;|--|\/\*|\*\//;

/**
 * The SQL text and parameters sent to the database. Equal bound values share one placeholder, so an
 * expression written twice (in SELECT and GROUP BY, say) is the same expression to the planner.
 */
export function render(f: Frag): Rendered {
  let text = '';
  const params: unknown[] = [];
  const index = new Map<string, number>();
  for (const c of f.chunks) {
    if (typeof c === 'string') text += c;
    else if (c instanceof Param) {
      let k = index.get(c.v);
      if (k === undefined) {
        params.push(c.v);
        k = params.length;
        index.set(c.v, k);
      }
      text += `$${k}`;
    } else {
      // drizzle SQL from another module: its untyped parameters get their own placeholders
      const sub = dialect.sqlToQuery(c);
      text += sub.sql.replace(/\$(\d+)/g, (_m, n: string) => {
        params.push(sub.params[Number(n) - 1]);
        return `$${params.length}`;
      });
    }
  }
  // chunks are checked one by one; this also covers text formed across chunk boundaries
  if (UNSAFE_TEXT.test(text)) throw new Error('Refusing to run SQL text with a statement separator or a comment');
  if (params.length > MAX_PARAMS) throw new SqlError(`Query is too large: it uses more than ${MAX_PARAMS.toLocaleString('en-US')} distinct values`, 0);
  return { text, params };
}

/**
 * drizzle SQL for rendered text. drizzle numbers parameters in order of appearance, which matches the
 * first use of each placeholder; later uses stay as `$n` text.
 */
export function toSql(r: Rendered): SQL {
  const parts: SQL[] = [];
  let last = 0;
  let seen = 0;
  for (const m of r.text.matchAll(/\$(\d+)/g)) {
    const k = Number(m[1]);
    parts.push(sql.raw(r.text.slice(last, m.index)));
    if (k === seen + 1) {
      parts.push(sql`${r.params[k - 1]}`);
      seen = k;
    } else if (k <= seen) parts.push(sql.raw(m[0]));
    else throw new Error('Placeholders out of order');
    last = m.index + m[0].length;
  }
  parts.push(sql.raw(r.text.slice(last)));
  return sql.join(parts, sql.raw(''));
}
