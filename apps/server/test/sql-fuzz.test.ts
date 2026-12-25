// Injection and escape fuzzing of the Data explorer dialect. Whatever the input (random token soup,
// comment and quote tricks, statement separators, unicode, system catalogs and admin functions, hostile
// values in literals, {{params}} and quoted names), compileSql either rejects it with a SqlError or
// produces one SELECT whose text holds no user-supplied value: values only travel as bound parameters.
// On the database, hostile literals come back verbatim, random grammar-built queries succeed or fail
// with a user-facing error, and nothing is ever written. Seeds are fixed (OPSVORN_FUZZ_SEED overrides
// them) and every failure names the seed and the input.
import { count } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Role } from '../src/shared/types';
import { auditLog, explorerHistory, logs, services, spans, users } from '../src/db/schema';
import { HttpError } from '../src/lib/util';
import { TABLES, type CatalogColumn, type CatalogTable } from '../src/telemetry/explorer/catalog';
import { compileSql, type CompileOptions } from '../src/telemetry/explorer/compiler';
import { ExplorerError, NIL_UUID, runSqlQuery, type SqlQueryOptions } from '../src/telemetry/explorer/execute';
import { MAX_PARAMS, render, type Rendered } from '../src/telemetry/explorer/frag';
import { MAX_QUERY_LENGTH, SqlError, tokenize } from '../src/telemetry/explorer/lexer';
import { parseSql, RESERVED } from '../src/telemetry/explorer/parser';
import { bootApm, type Session } from './apm-fixtures';

const SEED = Number(process.env.OPSVORN_FUZZ_SEED ?? 0x5eedc0de) >>> 0;
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const ROLES: Role[] = ['viewer', 'responder', 'admin', 'owner'];

interface Rng {
  next(): number;
  int(n: number): number;
  pick<T>(xs: readonly T[]): T;
  chance(p: number): boolean;
}

/** mulberry32: small, fast and reproducible. */
function rng(seed: number): Rng {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T>(xs: readonly T[]) => xs[int(xs.length)]!, chance: (p: number) => next() < p };
}

const opts = (o: Partial<CompileOptions> = {}): CompileOptions => ({ role: 'viewer', userId: NIL_UUID, now: NOW, ...o });
const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
/** String literals expand {{name}} too (into the same bound value): the tests' own model of that. */
const IN_TEXT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const namesIn = (v: string) => [...v.matchAll(IN_TEXT)].map((m) => m[1]!.toLowerCase());
const expand = (v: string, params: Record<string, string>) => v.replace(IN_TEXT, (m, n: string) => params[n.toLowerCase()] ?? m);
/** {{p}} = v, and a value for every other name written inside v. */
const paramsFor = (v: string, fill = 'ZqS') => ({ ...Object.fromEntries(namesIn(v).map((n) => [n, fill])), p: v });
const qname = (v: string) => `"${v.replaceAll('"', '""')}"`;
const show = (text: string) => JSON.stringify(text.length > 400 ? `${text.slice(0, 400)}…` : text);

/** Statements, locking clauses, admin functions and system catalogs that must never reach the database. */
const FORBIDDEN =
  /\b(insert|update|delete|merge|drop|alter|create|grant|revoke|truncate|copy|vacuum|analyze|execute|prepare|deallocate|listen|unlisten|notify|lock|reset|discard|refresh|returning|into|share|nowait|pg_\w+|information_schema|set_config|current_setting|dblink\w*|lo_\w+|query_to_xml\w*|txid_\w+)\b|\bversion\s*\(/i;
/** The only string literals compiled SQL may contain come from trusted catalog code ('error', '1 millisecond'…). */
const TRUSTED_LITERAL = /^[-a-z0-9_ .:]*$/i;

/** Invariants of every compiled query: one SELECT, no comment or separator, no user value in the text. */
function assertSafe(r: Rendered, input: string, markers: readonly string[] = []): void {
  const where = `${show(input)} compiled to ${show(r.text)}`;
  expect(r.text, where).toMatch(/^(SELECT|WITH|\()/);
  expect(r.text, where).not.toMatch(/;|--|\/\*|\*\/|\$\$|\\/);
  expect(r.text, where).not.toMatch(FORBIDDEN);
  expect(r.params.length, where).toBeLessThanOrEqual(MAX_PARAMS);
  for (const m of r.text.matchAll(/\$(\d+)/g)) {
    const k = Number(m[1]);
    expect(k >= 1 && k <= r.params.length, where).toBe(true);
  }
  for (const m of r.text.matchAll(/'((?:[^']|'')*)'/g)) expect(m[1], where).toMatch(TRUSTED_LITERAL);
  for (const m of markers) expect(r.text.includes(m), `${where} leaks ${show(m)}`).toBe(false);
}

type Outcome = { ok: true; r: Rendered } | { ok: false; err: SqlError };

/** Compiles and renders: rejections must be SqlErrors with an in-range offset, never a crash. */
function attempt(text: string, o: Partial<CompileOptions> = {}, tag = '', markers: readonly string[] = []): Outcome {
  let frag;
  try {
    frag = compileSql(text, opts(o)).frag;
  } catch (err) {
    if (!(err instanceof SqlError)) {
      throw new Error(`${tag} ${show(text)} threw ${(err as Error)?.stack ?? String(err)}`);
    }
    expect(Number.isInteger(err.offset) && err.offset >= 0 && err.offset <= Math.max(text.length, MAX_QUERY_LENGTH), `${tag} ${show(text)}: offset ${err.offset}`).toBe(true);
    expect(err.message.length, `${tag} ${show(text)}`).toBeGreaterThan(0);
    return { ok: false, err };
  }
  const r = render(frag);
  assertSafe(r, text, markers);
  return { ok: true, r };
}

// ---------------------------------------------------------------- material

const KEYWORDS = [
  'SELECT', 'select', 'SeLeCt', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT',
  'WITH', 'RECURSIVE', 'AS', 'JOIN', 'LEFT JOIN', 'CROSS JOIN', 'NATURAL JOIN', 'FULL JOIN', 'LATERAL', 'ON', 'USING', 'DISTINCT', 'DISTINCT ON',
  'ALL', 'ANY', 'SOME', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'TRUE', 'FALSE', 'LIKE', 'ILIKE',
  'SIMILAR TO', 'BETWEEN', 'SYMMETRIC', 'EXISTS', 'OVER', 'PARTITION BY', 'ROWS BETWEEN', 'WINDOW', 'FILTER', 'WITHIN GROUP', 'INTERVAL', 'CAST',
  'COLLATE', 'ESCAPE', 'AT TIME ZONE', 'FOR UPDATE', 'FOR SHARE', 'FOR NO KEY UPDATE', 'SKIP LOCKED', 'NOWAIT', 'INTO', 'RETURNING', 'VALUES',
  'TABLE', 'ONLY', 'TABLESAMPLE', 'FETCH FIRST', 'ROW', 'ARRAY', 'INSERT INTO', 'UPDATE', 'DELETE FROM', 'DROP TABLE', 'ALTER TABLE', 'TRUNCATE',
  'GRANT', 'REVOKE', 'COPY', 'CREATE', 'DO', 'CALL', 'EXECUTE', 'PREPARE', 'SET', 'SET ROLE', 'RESET ALL', 'LISTEN', 'NOTIFY', 'LOCK', 'VACUUM',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'EXPLAIN', 'ANALYZE', 'SHOW', 'LOAD', 'DISCARD ALL', 'MERGE INTO', 'IMPORT FOREIGN SCHEMA',
];
const NAMES = [
  'logs', 'spans', 'traces', 'metrics', 'incidents', 'users', 'audit_log', 'services', 'oncall_now', 'reference.customers', 'views.daily',
  'service', 'status', 'message', 'ts', 'attributes', 'duration_ms', 'id', 'name', 'email', 'password_hash', 'token_hash', 'x', 'l', 'l.service',
  'logs.service', 'pg_class', 'pg_catalog.pg_tables', 'pg_catalog', 'information_schema.tables', 'information_schema.columns', 'pg_shadow',
  'pg_authid', 'pg_user', 'pg_roles', 'pg_stat_activity', 'pg_settings', 'pg_file_settings', 'pg_hba_file_rules', 'public.users', 'public',
  'sessions', 'api_keys', 'explorer_queries', 'explorer_tables', '"pg_class"', '"PG_CATALOG"."PG_CLASS"', 'pg_temp.x', 'xmin', 'ctid', 'oid',
  'tableoid', 'current_user', 'session_user', 'current_database', 'current_schema',
];
const CALLS = [
  'pg_sleep(1)', 'pg_sleep', 'pg_sleep_for(\'1 hour\')', "pg_read_file('/etc/passwd')", "pg_read_binary_file('x')", "pg_ls_dir('.')",
  'pg_terminate_backend(1)', 'pg_cancel_backend(1)', 'pg_advisory_lock(1)', 'pg_backend_pid()', 'pg_reload_conf()', "set_config('a', 'b', false)",
  "current_setting('is_superuser')", 'version()', "dblink('x', 'y')", "dblink_exec('x', 'y')", "lo_import('/x')", "lo_export(1, '/x')",
  "query_to_xml('select 1', true, true, '')", 'txid_current()', "nextval('s')", "setval('s', 1)", 'now()', 'count(*)', 'lower(service)',
  'coalesce(', "json_extract(attributes, 'a')", 'p95(duration_ms)', 'generate_series(1, 1000000000)', "repeat('x', 1000000000)",
  "pg_catalog.lower('x')", "public.lower('x')", "\"lower\"('x')", "to_regclass('pg_class')", "'pg_class'::regclass", "format('%I', 'x')",
  "concat(', ', 'x')", "string_agg(message, '; ')", "regexp_replace(message, '.*', '; DROP TABLE logs')",
];
const STRINGS = [
  "'x'", "''", "'a''b'", "'", "''''", "'\\'", "'\\''", "E'\\x41'", "e'\\''", "U&'\\0041'", "B'101'", "X'ff'", "N'x'", '$$x$$', '$tag$x$tag$',
  '$1', '$', "'; DROP TABLE logs; --'", "'%'", "'_'", "'\\x00'", "'{{x}}'", "'*/'", "'/*'", "'--'", "';'",
];
const QUOTED = ['"', '""', '"a""b"', '"x; DROP TABLE logs; --"', '"--"', '"/*"', '"*/"', '"service"', '"Service"', '"SERVICE"', '" service"', '"$1"'];
const TRICKS = [
  '--', '-- x\n', '--\r', '/*', '*/', '/* x */', '/* /* nested */ */', '/* /* */', '/*/', '*/*', '/**/', ';', ';;', '; SELECT 1', '；', '\u037e',
  '\\g', '\\\\', '\\', '\\x', '{{x}}', '{{ x }}', '{{', '}}', '{{x;y}}', '{{1}}', '{{pg_sleep}}', '{x}', '{{ x', '{{x}', '{{}}',
];
const PUNCT = [
  '(', ')', '(', ')', ',', ',', '.', '::', '::text', '::regclass', '::oid', '::json', '[', ']', '[1]', '=', '<>', '!=', '<=', '>=', '||', '+', '-',
  '*', '/', '%', '^', '@>', '<@', '->', '->>', '#>', '#>>', '?', '?|', '&&', '!', '~', '~*', '!~', '|', '&', '#', '@', '`', ':=', '=>', ':x',
];
const NUMBERS = ['0', '1', '-1', '1.5', '.5', '5.', '1e3', '1e-3', '1e309', '9223372036854775808', '0x1f', '1_000', 'NaN', 'Infinity', '1..2', '00', '1e'];
const UNICODE = [
  '\u2028', '\u2029', '\u00a0', '\u200b', '\u200d', '\u202e', '\u2066', '\ufeff', '\u0000', '\ud800', '\udc00', '😀', 'ＳＥＬＥＣＴ', 'İ', 'ß', 'ﬀ',
  'é', 'e\u0301', '\u0085', '\u3000', '‘x’', '“x”', 'ʼ', 'ǅ', '١', '\u0661', '\u00ad', '\u034f', 'Ω', 'ı',
];
const SEPARATORS = [' ', ' ', ' ', '', '\n', '\t', '\r\n', ' /*c*/ ', ' --c\n', '\f', '\u00a0'];
const SOUP = [...KEYWORDS, ...NAMES, ...CALLS, ...STRINGS, ...QUOTED, ...TRICKS, ...PUNCT, ...NUMBERS, ...UNICODE];

/** Valid queries that mutations start from, so the fuzzing reaches the compiler and not only the lexer. */
const BASES = [
  'SELECT 1 AS a',
  "SELECT service, count(*) AS n FROM logs WHERE ts > now() - interval '1 hour' GROUP BY service ORDER BY n DESC LIMIT 10",
  "SELECT l.message, s.duration_ms FROM logs l JOIN spans s ON s.trace_id = l.trace_id WHERE l.status = 'error' ORDER BY s.duration_ms DESC",
  'WITH e AS (SELECT service, status FROM logs) SELECT service, count_if(status = \'error\') AS errors FROM e GROUP BY service',
  "SELECT id, title, severity FROM incidents WHERE status <> 'resolved' AND created_at > now() - interval '30 days'",
  "SELECT service, p95(duration_ms) AS p95 FROM spans WHERE service IN ('checkout', 'payments') GROUP BY 1",
  "SELECT json_extract(attributes, 'customer.tier') AS tier, count(*) AS n FROM logs GROUP BY tier HAVING count(*) > 1",
  "SELECT date_trunc('minute', ts) AS t, count(*) AS n FROM logs GROUP BY t ORDER BY t",
  "SELECT service, message, row_number() OVER (PARTITION BY service ORDER BY ts DESC) AS rn FROM logs WHERE message LIKE '%fail%'",
  "SELECT CASE WHEN status = 'error' THEN 'bad' ELSE 'ok' END AS v, coalesce(host, '-') AS h FROM logs WHERE host IS NOT NULL",
  'SELECT model, sum(cost_usd) AS cost FROM llm_spans GROUP BY model ORDER BY cost DESC',
  'SELECT name, email FROM users ORDER BY name',
  "SELECT a.service FROM logs a WHERE EXISTS (SELECT 1 FROM spans b WHERE b.service = a.service AND b.status = 'error')",
  "SELECT service FROM logs WHERE status = {{status}} AND message ILIKE {{pattern}}",
  "SELECT 'a' || {{x}} AS v UNION ALL SELECT {{x}}",
];

/** Hostile values: injection classics, comment and quote tricks, escapes, unicode and odd whitespace. */
const PAYLOADS = [
  "'; DROP TABLE logs; --",
  "' OR '1'='1",
  "' OR 1=1 --",
  "') OR ('1'='1",
  "'; SELECT pg_sleep(10); --",
  "\\'; DROP TABLE users; --",
  '\\',
  '\\\\',
  "\\'",
  "''",
  "'",
  '"',
  '""',
  '"; DROP TABLE logs; --',
  '$$; DROP TABLE logs; $$',
  '$1',
  '$tag$ x $tag$',
  ';',
  '; COMMIT; DROP TABLE logs; BEGIN;',
  '--',
  '/*',
  '*/',
  '*/ DROP TABLE logs /*',
  '/* /* */',
  '%',
  '_',
  '%_\\%',
  '{{x}}',
  '{{ status }}',
  '\n',
  '\r\n',
  '\t',
  ' ',
  '',
  'NULL',
  '\\N',
  'null',
  '😀🔥',
  '\u202eevil\u202c',
  '\u200b\u200d\ufeff',
  '\u2028\u2029',
  'ＳＥＬＥＣＴ；',
  'e\u0301 é',
  '𝔘𝔫𝔦𝔠𝔬𝔡𝔢',
  '\uffff',
  'ß İ ı',
  '<script>alert(1)</script>',
  '{"a":[1,{"b":"c"}]}',
  "E'\\x41'",
  "U&'\\0041'",
  'x'.repeat(5000),
  "'".repeat(257),
];

function randomPayload(r: Rng, marker: string): string {
  const parts = [marker];
  const n = 1 + r.int(8);
  for (let i = 0; i < n; i++) {
    const roll = r.int(4);
    if (roll === 0) parts.push(r.pick(PAYLOADS).slice(0, 200));
    else if (roll === 1) parts.push(r.pick(SOUP));
    else if (roll === 2) parts.push(String.fromCodePoint(1 + r.int(0xd7ff)));
    else parts.push(r.pick(["'", '"', '\\', ';', '--', '/*', '*/', '$$', '{{', '}}', '\n', '%', '_']));
  }
  // values must be valid Unicode without NUL (the lexer rejects those, see below)
  return parts.join(r.pick(['', ' ', "'", '\n'])).replaceAll('\u0000', '').replace(/[\ud800-\udfff]/g, (ch, i: number, s: string) => {
    const c = s.charCodeAt(i);
    const pairedHigh = c <= 0xdbff && /[\udc00-\udfff]/.test(s[i + 1] ?? '');
    const pairedLow = c >= 0xdc00 && /[\ud800-\udbff]/.test(s[i - 1] ?? '');
    return pairedHigh || pairedLow ? ch : '?';
  });
}

function mutate(r: Rng, base: string): string {
  const words = base.split(/(\s+)/);
  const n = 1 + r.int(3);
  for (let k = 0; k < n; k++) {
    const i = r.int(words.length + 1);
    const roll = r.int(5);
    if (roll === 0 && words.length > 1) words.splice(r.int(words.length), 1);
    else if (roll === 1 && words.length) words.splice(i, 0, words[r.int(words.length)]!);
    else words.splice(i, 0, r.pick(SEPARATORS), r.pick(SOUP), r.pick(SEPARATORS));
  }
  return words.join('');
}

function soup(r: Rng): string {
  const n = 1 + r.int(30);
  let out = r.chance(0.4) ? 'SELECT ' : '';
  for (let i = 0; i < n; i++) out += r.pick(SOUP) + r.pick(SEPARATORS);
  return out;
}

// ---------------------------------------------------------------- grammar-built queries over the catalog

type Ty = CatalogColumn['type'];

/** Random, mostly well-typed SELECTs over one or two catalog tables, with hostile literals and {{p}}. */
function randomSelect(r: Rng): string {
  const t = r.pick(TABLES);
  const joined = r.chance(0.15) ? r.pick(TABLES.filter((x) => x.columns.some((c) => c.type === 'text'))) : undefined;
  const aliasA = joined || r.chance(0.4) ? 'a' : '';
  const scope: Array<{ alias: string; table: CatalogTable }> = [{ alias: aliasA, table: t }];
  if (joined) scope.push({ alias: 'b', table: joined });
  const colName = (c: CatalogColumn) => (RESERVED.has(c.name.toUpperCase()) || r.chance(0.3) ? qname(c.name) : c.name);
  const ref = (alias: string, c: CatalogColumn) => (alias ? `${alias}.${colName(c)}` : colName(c));
  const cols = (type?: Ty) =>
    scope.flatMap((s) => s.table.columns.filter((c) => !type || c.type === type).map((c) => ({ s, c })));
  const col = (type: Ty): string | undefined => {
    const xs = cols(type);
    if (!xs.length) return undefined;
    const { s, c } = r.pick(xs);
    return ref(s.alias, c);
  };
  const hostile = () => lit(r.chance(0.5) ? r.pick(PAYLOADS).slice(0, 80) : randomPayload(r, 'ZqG').slice(0, 80));

  const num = (d: number): string => {
    const c = col('number');
    if (d > 2 || r.chance(0.3)) return c && r.chance(0.6) ? c : r.pick(['0', '1', '2', '10', '-3', '0.5', '1e3', '100000']);
    switch (r.int(9)) {
      case 0: return `(${num(d + 1)} + ${num(d + 1)})`;
      case 1: return `(${num(d + 1)} * ${num(d + 1)})`;
      case 2: return `(${num(d + 1)} / ${num(d + 1)})`;
      case 3: return `abs(${num(d + 1)})`;
      case 4: return `coalesce(${num(d + 1)}, 0)`;
      case 5: return `length(${text(d + 1)})`;
      case 6: return `greatest(${num(d + 1)}, ${num(d + 1)})`;
      case 7: return `CASE WHEN ${bool(d + 1)} THEN ${num(d + 1)} ELSE ${num(d + 1)} END`;
      default: return r.chance(0.5) ? `to_number({{p}})` : `round(${num(d + 1)}, 2)`;
    }
  };
  const text = (d: number): string => {
    const c = col('text');
    if (d > 2 || r.chance(0.3)) return c && r.chance(0.6) ? c : r.chance(0.3) ? '{{p}}' : hostile();
    switch (r.int(9)) {
      case 0: return `lower(${text(d + 1)})`;
      case 1: return `upper(${text(d + 1)})`;
      case 2: return `concat(${text(d + 1)}, ${hostile()})`;
      case 3: return `(${text(d + 1)} || ${text(d + 1)})`;
      case 4: return `coalesce(${text(d + 1)}, ${hostile()})`;
      case 5: return `substr(${text(d + 1)}, 1, 3)`;
      case 6: return `replace(${text(d + 1)}, ${hostile()}, ${hostile()})`;
      case 7: return `regexp_replace(${text(d + 1)}, ${r.chance(0.5) ? "'[0-9]+'" : '{{p}}'}, '#')`;
      default: return `to_text(${num(d + 1)})`;
    }
  };
  const time = (): string => {
    const c = col('timestamp');
    return c && r.chance(0.7) ? c : r.pick(['now()', "now() - interval '1 hour'", "date_trunc('hour', now())"]);
  };
  const any = (d: number): string => {
    const roll = r.int(6);
    if (roll === 0) return num(d);
    if (roll === 1) return text(d);
    if (roll === 2) return time();
    if (roll === 3) return bool(d);
    const c = cols();
    if (!c.length) return text(d);
    const { s, c: cc } = r.pick(c);
    return ref(s.alias, cc);
  };
  function bool(d: number): string {
    const c = col('bool');
    if (d > 2) return c ?? `${num(d)} > ${num(d)}`;
    switch (r.int(12)) {
      case 0: return c ?? 'TRUE';
      case 1: return `${num(d + 1)} > ${num(d + 1)}`;
      case 2: return `${text(d + 1)} = ${text(d + 1)}`;
      case 3: return `${text(d + 1)} LIKE ${r.chance(0.5) ? lit(`%${randomPayload(r, 'ZqL').slice(0, 20)}%`) : '{{p}}'}`;
      case 4: return `${text(d + 1)} ILIKE {{p}}`;
      case 5: return `${any(d + 1)} IS ${r.chance(0.5) ? 'NOT ' : ''}NULL`;
      case 6: return `${text(d + 1)} ${r.chance(0.3) ? 'NOT ' : ''}IN (${hostile()}, ${hostile()}, {{p}})`;
      case 7: return `NOT ${bool(d + 1)}`;
      case 8: return `(${bool(d + 1)} AND ${bool(d + 1)})`;
      case 9: return `(${bool(d + 1)} OR ${bool(d + 1)})`;
      case 10: return `${num(d + 1)} BETWEEN ${num(d + 1)} AND ${num(d + 1)}`;
      default: return `${time()} > now() - interval '${1 + r.int(48)} hours'`;
    }
  }

  const from = joined
    ? (() => {
        const ta = t.columns.filter((c) => c.type === 'text');
        const tb = joined.columns.filter((c) => c.type === 'text');
        const on = ta.length ? `a.${colName(r.pick(ta))} = b.${colName(r.pick(tb))}` : 'TRUE';
        return `${t.name} a ${r.chance(0.5) ? 'LEFT JOIN' : 'JOIN'} ${joined.name} b ON ${on}`;
      })()
    : `${t.name}${aliasA ? ` ${r.chance(0.5) ? 'AS ' : ''}${aliasA}` : ''}`;
  const conds: string[] = [];
  if (r.chance(0.6)) conds.push(bool(0));
  if (t.time && r.chance(0.5)) conds.push(`${ref(aliasA, { name: t.time.column } as CatalogColumn)} > now() - interval '${1 + r.int(30)} days'`);
  const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';

  let body: string;
  if (r.chance(0.35)) {
    const groups = Array.from({ length: r.int(3) }, () => any(1));
    const aggs = Array.from({ length: 1 + r.int(3) }, () =>
      r.pick([
        () => 'count(*)',
        () => `sum(${num(1)})`,
        () => `avg(${num(1)})`,
        () => `min(${any(1)})`,
        () => `max(${any(1)})`,
        () => `p95(${num(1)})`,
        () => `count_if(${bool(1)})`,
        () => `count_distinct(${text(1)})`,
        () => `string_agg(${text(1)}, ${hostile()})`,
      ])(),
    );
    const items = [...groups.map((g, i) => `${g} AS g${i}`), ...aggs.map((a, i) => `${a} AS m${i}`)];
    body = `SELECT ${items.join(', ')} FROM ${from}${where}`;
    if (groups.length) body += ` GROUP BY ${groups.map((_, i) => (r.chance(0.5) ? `g${i}` : String(i + 1))).join(', ')}`;
    if (r.chance(0.3)) body += ` HAVING count(*) > ${r.int(3)}`;
    if (r.chance(0.5)) body += ` ORDER BY ${r.chance(0.5) ? 'm0' : String(1 + r.int(items.length))}${r.chance(0.5) ? ' DESC' : ''}`;
  } else {
    const items = r.chance(0.15)
      ? ['*']
      : Array.from({ length: 1 + r.int(4) }, (_, i) => `${any(0)} AS ${r.chance(0.3) ? qname(randomPayload(r, `ZqA${i}`).slice(0, 40)) : `c${i}`}`);
    if (r.chance(0.1)) {
      const c = cols();
      if (c.length) {
        const o = r.pick(c);
        items.push(`row_number() OVER (ORDER BY ${ref(o.s.alias, o.c)}) AS rn`);
      }
    }
    body = `SELECT ${r.chance(0.1) ? 'DISTINCT ' : ''}${items.join(', ')} FROM ${from}${where}`;
    if (r.chance(0.4)) body += ` ORDER BY 1${r.chance(0.5) ? ' DESC' : ''}`;
  }
  if (r.chance(0.5)) body += ` LIMIT ${r.int(2000)}`;
  if (r.chance(0.1)) body += ` OFFSET ${r.int(50)}`;
  if (r.chance(0.1)) body = `WITH w AS (${body}) SELECT * FROM w`;
  else if (r.chance(0.05)) body = `(${body}) UNION ALL (${body})`;
  return body;
}

// ---------------------------------------------------------------- compile-only fuzzing

describe('random input', () => {
  it('rejects or safely compiles random token streams', () => {
    const r = rng(SEED);
    let ok = 0;
    for (let i = 0; i < 4000; i++) {
      if (attempt(soup(r), { role: r.pick(ROLES) }, `seed ${SEED} soup #${i}`).ok) ok++;
    }
    expect(ok).toBeLessThan(4000);
  });

  it('rejects or safely compiles mutations of valid queries', () => {
    const r = rng(SEED + 1);
    let ok = 0;
    for (let i = 0; i < 4000; i++) {
      const params = { status: r.pick(PAYLOADS), pattern: '%x%', x: randomPayload(r, `ZqM${i}k`) };
      if (attempt(mutate(r, r.pick(BASES)), { role: r.pick(ROLES), params }, `seed ${SEED + 1} mutation #${i}`, [params.x.slice(0, 12)]).ok) ok++;
    }
    // enough mutations survive for the invariants to be exercised
    expect(ok).toBeGreaterThan(200);
  });

  it('compiles grammar-built queries into safe SQL', () => {
    const r = rng(SEED + 2);
    let ok = 0;
    for (let i = 0; i < 1500; i++) {
      const p = randomPayload(r, `ZqP${i}k`);
      if (attempt(randomSelect(r), { role: 'owner', params: { p } }, `seed ${SEED + 2} grammar #${i}`, [`ZqP${i}k`, 'ZqG', 'ZqL', 'ZqA']).ok) ok++;
    }
    expect(ok).toBeGreaterThan(500);
  });
});

describe('hostile values', () => {
  const r = rng(SEED + 3);
  const values = [...PAYLOADS, ...Array.from({ length: 400 }, (_, i) => randomPayload(r, `ZqV${i}k`))];
  /** Distinctive values must not show up in the SQL text (short ones like '%' legitimately can). */
  const markersOf = (v: string) => (v.startsWith('ZqV') ? [v.slice(0, v.indexOf('k') + 1)] : v.length >= 8 && /[^\w\s]/.test(v) ? [v] : []);

  it('binds string literals and {{params}} as parameters', () => {
    for (const v of values) {
      const m = markersOf(v);
      const params = paramsFor(v);
      const x = expand(v, params);
      for (const [text, bound] of [
        [`SELECT ${lit(v)} AS v`, [x]],
        ['SELECT {{p}} AS v', [v]],
        [`SELECT ${lit(v)}::text AS v, {{p}} || ${lit(v)} AS w`, [x, v]],
        [`SELECT count(*) AS n FROM logs WHERE message = ${lit(v)} OR service LIKE ${lit(v)} OR host = {{p}}`, [x, v]],
        [`SELECT count(*) AS n FROM logs WHERE service IN (${lit(v)}, {{p}}, ${lit(`${v}x`)})`, [x, v, `${x}x`]],
        [`SELECT CASE WHEN ${lit(v)} = 'a' THEN ${lit(v)} ELSE {{p}} END AS v`, [x, v]],
        [`SELECT concat(service, ${lit(v)}) AS v FROM logs WHERE starts_with(message, {{p}})`, [x, v]],
        [`SELECT '<{{p}}>' AS v`, [`<${v}>`]],
      ] as const) {
        const o = attempt(text, { params }, `value ${show(v)}`, m);
        expect(o.ok, `${show(text)}: ${o.ok ? '' : o.err.message}`).toBe(true);
        if (o.ok) for (const b of bound) expect(o.r.params, show(text)).toContain(b);
      }
    }
  });

  it('expands {{name}} inside strings into the bound value only, once', () => {
    const r = compileSql("SELECT '%{{q}}%' AS a, '{{ Q }}' AS b, '{{q}}{{r}}' AS c", opts({ params: { q: "'); DROP TABLE logs; --{{r}}", r: '{{q}}' } }));
    const { text: sql, params: bound } = render(r.frag);
    expect(sql).not.toContain('DROP');
    expect(bound).toContain("%'); DROP TABLE logs; --{{r}}%");
    expect(bound).toContain("'); DROP TABLE logs; --{{r}}");
    expect(bound).toContain("'); DROP TABLE logs; --{{r}}{{q}}");
    expect(() => compileSql("SELECT 'a{{missing}}b' AS a", opts())).toThrow(/Missing value for \{\{missing\}\}/);
  });

  it('validates typed and structural uses of values without crashing', () => {
    for (const v of values) {
      const m = markersOf(v);
      for (const text of [
        `SELECT json_extract(attributes, ${lit(v)}) AS v FROM logs`,
        `SELECT count(*) AS n FROM logs WHERE ts > ${lit(v)}`,
        `SELECT count(*) AS n FROM logs WHERE ts > {{p}}`,
        `SELECT now() - interval ${lit(v)} AS t`,
        `SELECT date_trunc(${lit(v)}, now()) AS t`,
        `SELECT ${lit(v)}::number AS n, ${lit(v)}::bool AS b`,
        `SELECT ${lit(v)}::timestamp AS t, ${lit(v)}::json AS j, ${lit(v)}::uuid AS u`,
        `SELECT to_timestamp(${lit(v)}) AS t, to_number({{p}}) AS n`,
        `SELECT regexp_like(message, ${lit(v)}) AS v FROM logs`,
        `SELECT count(*) AS n FROM logs LIMIT ${lit(v)}`,
        `SELECT 1 AS ${qname(v)}`,
        `SELECT ${qname(v)} FROM logs`,
        `SELECT * FROM reference.${qname(v)}`,
        `SELECT * FROM ${qname(v)}`,
        `SELECT 1 AS a FROM logs AS ${qname(v)}`,
        `WITH ${qname(v)} AS (SELECT 1 AS a) SELECT a FROM ${qname(v)}`,
      ]) {
        const o = attempt(text, { params: { p: v } }, `value ${show(v)}`, m);
        // a quoted output name is kept for the result only: it never reaches the SQL text
        if (o.ok && text.startsWith('SELECT 1 AS "')) expect(compileSql(text, opts()).columns[0]!.name).toBe(v);
      }
    }
  });

  it('rejects NUL and broken Unicode in values', () => {
    for (const bad of ['\u0000', 'a\u0000b', '\ud800', 'x\udc00y']) {
      expect(attempt(`SELECT ${lit(bad)} AS v`).ok).toBe(false);
      expect(attempt(`SELECT 1 AS ${qname(bad)}`).ok).toBe(false);
      expect(attempt('SELECT {{p}} AS v', { params: { p: bad } }).ok).toBe(false);
      expect(attempt("SELECT 'a{{p}}b' AS v", { params: { p: bad } }).ok).toBe(false);
      expect(attempt("SELECT interval '{{p}}' AS v", { params: { p: bad } }).ok).toBe(false);
      expect(attempt('SELECT 1 AS v', { params: { p: bad } }).ok).toBe(true);
    }
  });
});

describe('rejections', () => {
  it('rejects every statement that is not a single SELECT, however it is disguised', () => {
    for (const text of [
      'DROP TABLE logs', 'drop table logs', 'INSERT INTO logs VALUES (1)', "UPDATE users SET role = 'owner'", 'DELETE FROM logs', 'TRUNCATE logs',
      'ALTER TABLE logs DROP COLUMN message', 'GRANT ALL ON logs TO public', "COPY logs TO PROGRAM 'id'", "COPY (SELECT 1) TO '/tmp/x'",
      'CREATE TABLE x (a int)', 'DO $$ BEGIN PERFORM pg_sleep(1); END $$', 'CALL p()', 'EXECUTE p', 'PREPARE p AS SELECT 1',
      'SET statement_timeout = 0', 'SET ROLE postgres', 'RESET ALL', 'LISTEN x', 'NOTIFY x', 'LOCK logs', 'VACUUM', 'BEGIN', 'COMMIT', 'ROLLBACK',
      'EXPLAIN SELECT 1', 'EXPLAIN ANALYZE DELETE FROM logs', 'SHOW ALL', "LOAD 'x'", 'DISCARD ALL', 'VALUES (1)', 'TABLE logs',
      'SELECT 1; DROP TABLE logs', 'SELECT 1;DROP TABLE logs', 'SELECT 1 ; ; ', 'SELECT 1;\n-- x\nDROP TABLE logs', 'SELECT 1 AS a; SELECT pg_sleep(10)',
      'SELECT 1 AS a\uff1bDROP TABLE logs', 'SELECT 1 AS a\u037e DROP TABLE logs', 'SELECT * INTO x FROM logs', 'SELECT * FROM logs FOR UPDATE',
      'SELECT * FROM logs FOR SHARE', 'SELECT * FROM logs FOR NO KEY UPDATE SKIP LOCKED', 'WITH d AS (DELETE FROM logs RETURNING *) SELECT * FROM d',
      'WITH d AS (INSERT INTO logs DEFAULT VALUES RETURNING 1) SELECT 1', 'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT n FROM r',
      'SELECT * FROM logs, LATERAL (SELECT pg_sleep(1)) x', 'SELECT * FROM ROWS FROM (pg_sleep(1))', 'SELECT (DELETE FROM logs)', 'SELECT 1 \\g',
      'SELECT 1 \\! id', 'SELECT 1 /* unterminated', "SELECT '1", 'SELECT "x', 'SELECT 1 AS a /* /* nested */', 'SELECT $$; DROP TABLE logs; $$ AS v',
      'SELECT $1 AS v', "SELECT E'\\'; DROP TABLE logs; --' AS v", "SELECT U&'\\0027' AS v", "SELECT B'1' AS v", "SELECT X'27' AS v", "SELECT N'x' AS v",
      'SELECT 1 AS a \u0000; DROP TABLE logs', "SELECT '\u0000' AS v", 'SELECT "\u0000" FROM logs', "SELECT '\ud800' AS v", 'SELECT \u2018x\u2019 AS v',
      'SELECT \u201cx\u201d FROM logs', '\uff33\uff25\uff2c\uff25\uff23\uff34 1', 'SELECT 1 AS \uff21\uff22', 'SELECT\u20281 AS a', 'SELECT\u00a01 AS a',
      'SELECT\u200b1 AS a', '\ufeffSELECT 1 AS a', 'SELECT 1 AS a UNION SELECT pg_sleep(1)', 'SELECT pg_sleep(1) AS a',
    ]) {
      for (const role of ['viewer', 'owner'] as Role[]) expect(attempt(text, { role }).ok, `${show(text)} as ${role}`).toBe(false);
    }
  });

  it('rejects system catalogs, internal tables and hidden columns', () => {
    for (const from of [
      'pg_class', 'pg_catalog.pg_class', 'pg_catalog.pg_tables', '"pg_catalog"."pg_class"', 'PG_CATALOG.PG_CLASS', 'information_schema.tables',
      'information_schema.columns', 'pg_shadow', 'pg_authid', 'pg_user', 'pg_roles', 'pg_stat_activity', 'pg_settings', 'pg_file_settings',
      'pg_hba_file_rules', 'pg_temp.x', 'public.users', 'public.logs', 'sessions', 'api_keys', 'explorer_queries', 'explorer_tables', 'explorer_history',
      'reference.pg_class', 'views.pg_class', 'reference."pg_class"', 'logs.logs', '"logs"."logs"', 'pg_catalog.lower', 'drizzle.__drizzle_migrations',
    ]) {
      for (const role of ROLES) expect(attempt(`SELECT * FROM ${from}`, { role }).ok, `${from} as ${role}`).toBe(false);
    }
    for (const col of ['password_hash', 'xmin', 'xmax', 'ctid', 'oid', 'tableoid', 'cmin']) {
      expect(attempt(`SELECT ${col} FROM users`, { role: 'owner' }).ok, col).toBe(false);
      expect(attempt(`SELECT u.${col} FROM users u`, { role: 'owner' }).ok, col).toBe(false);
      expect(attempt(`SELECT count(*) AS n FROM logs WHERE ${col} IS NOT NULL`, { role: 'owner' }).ok, col).toBe(false);
    }
  });

  it('rejects admin functions and anything outside the function allowlist', () => {
    for (const call of [
      'pg_sleep(1)', "pg_sleep_for('1 hour')", "pg_read_file('/etc/passwd')", "pg_read_binary_file('x')", "pg_ls_dir('.')", 'pg_terminate_backend(1)',
      'pg_cancel_backend(1)', 'pg_advisory_lock(1)', 'pg_backend_pid()', 'pg_reload_conf()', "set_config('statement_timeout', '0', false)",
      "current_setting('is_superuser')", 'version()', 'current_database()', 'current_user', 'session_user', 'current_schema()', "to_regclass('x')",
      "'pg_class'::regclass", "'1'::oid", "format('%s', 'x')", 'generate_series(1, 10)', "repeat('x', 10)", "pg_catalog.lower('x')",
      "public.lower('x')", "nextval('s')", 'txid_current()', "dblink('a', 'b')", "lo_import('/x')", "query_to_xml('select 1', true, true, '')",
      "has_table_privilege('users', 'select')", 'inet_server_addr()', "convert_from('x', 'UTF8')", "xmlparse(document '<x/>')",
      "jsonb_populate_record(NULL, '{}')", 'row_to_json(logs)', 'array_fill(1, ARRAY[1000000])',
    ]) {
      expect(attempt(`SELECT ${call} AS v`, { role: 'owner' }).ok, call).toBe(false);
      expect(attempt(`SELECT count(*) AS n FROM logs WHERE ${call} IS NOT NULL`, { role: 'owner' }).ok, call).toBe(false);
    }
  });

  it('drops comments: they never reach the database', () => {
    for (const text of [
      'SELECT 1 AS a -- ; DROP TABLE logs',
      'SELECT 1 AS a /* ; DROP TABLE logs */',
      'SELECT /* /* nested; */ DROP TABLE logs; */ 1 AS a',
      'SELECT 1 AS a /* /* */ ; DROP TABLE logs -- */',
      'SELECT 1 AS a;\n-- ; DROP TABLE logs',
      'SELECT 1 AS a; /* DROP TABLE logs */',
      'SELECT 1 AS a--\r\n',
      "SELECT '--' AS a, '/*' AS b, '*/' AS c, ';' AS d",
      'SELECT 1 AS "--", 2 AS "/*", 3 AS "*/", 4 AS ";"',
      'SELECT 1/*x*/AS/*y*/a',
      'SELECT 1-- x\nAS a',
      'SELECT 2 - -1 AS a',
      'SELECT 4 /2 AS a, 3*/**/2 AS b',
    ]) {
      const o = attempt(text, {}, 'comments', ['DROP']);
      expect(o.ok, `${show(text)}: ${o.ok ? '' : o.err.message}`).toBe(true);
    }
  });
});

describe('size limits', () => {
  it('rejects deep nesting and long chains with a SqlError, not a stack overflow', () => {
    for (const text of [
      `SELECT ${'('.repeat(5000)}1${')'.repeat(5000)} AS a`,
      `SELECT ${'NOT '.repeat(15_000)}TRUE AS a`,
      `SELECT ${'- '.repeat(15_000)}1 AS a`,
      `SELECT ${'(SELECT '.repeat(3000)}1${')'.repeat(3000)} AS a`,
      `SELECT * FROM ${'(SELECT * FROM '.repeat(2000)}logs${') x'.repeat(2000)}`,
      `SELECT ${'coalesce('.repeat(4000)}1${', 1)'.repeat(4000)} AS a`,
      `SELECT ${'CASE WHEN TRUE THEN '.repeat(2000)}1${' END'.repeat(2000)} AS a`,
      `SELECT ${Array(9000).fill('1').join(' + ')} AS a`,
      `SELECT ${Array(9000).fill("'x'").join(' || ')} AS a`,
      `SELECT 1 AS a FROM logs WHERE ${Array(4000).fill("service = 'x'").join(' OR ')}`,
      `SELECT 1 AS a FROM logs WHERE ${Array(4000).fill('TRUE').join(' AND ')}`,
      `WITH ${Array.from({ length: 1500 }, (_, i) => `c${i} AS (SELECT ${i} AS v)`).join(', ')} SELECT 1 AS a`,
      `${Array(3000).fill('(SELECT 1 AS a)').join(' UNION ALL ')}`,
      `SELECT ${Array.from({ length: 2000 }, (_, i) => `json_extract(attributes, 'k${i}') AS c${i}`).join(', ')} FROM logs`,
    ]) {
      expect(text.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH);
      attempt(text, { role: 'owner' }, 'size');
    }
  });

  it('keeps reasonable nesting, chains and lists working', () => {
    for (const text of [
      `SELECT ${'('.repeat(40)}1${')'.repeat(40)} AS a`,
      `SELECT ${Array(100).fill('1').join(' + ')} AS a`,
      `SELECT 1 AS a FROM logs WHERE service IN (${Array.from({ length: 5000 }, (_, i) => `'s${i}'`).join(', ')})`,
      `SELECT ${Array.from({ length: 200 }, (_, i) => `${i} AS c${i}`).join(', ')}`,
    ]) {
      const o = attempt(text, { role: 'owner' }, 'size');
      expect(o.ok, o.ok ? '' : o.err.message).toBe(true);
    }
  });

  it('caps the length and the token count', () => {
    expect(attempt(`SELECT 1 AS a -- ${'x'.repeat(MAX_QUERY_LENGTH)}`).ok).toBe(false);
    expect(attempt(`SELECT ${'1,'.repeat(25_000)}1`).ok).toBe(false);
    expect(() => tokenize(`SELECT ${'1,'.repeat(25_000)}1`)).toThrow(SqlError);
    expect(() => parseSql(`SELECT ${'('.repeat(5000)}1${')'.repeat(5000)}`)).toThrow(SqlError);
  });
});

// ---------------------------------------------------------------- on the database

describe('on the database', () => {
  let s: Session;
  const MIN = 60_000;
  const q = (sql: string, o: Partial<SqlQueryOptions> = {}) =>
    runSqlQuery(s.opsvorn.ctx, { sql, role: 'owner', userId: NIL_UUID, audit: false, from: Date.now() - 24 * 60 * MIN, to: Date.now() + MIN, ...o });
  const stored = PAYLOADS.filter((p) => p.length < 1000);

  async function counts(): Promise<Record<string, number>> {
    const db = s.opsvorn.ctx.db;
    const tables = { logs, spans, users, services, auditLog, explorerHistory };
    const out: Record<string, number> = {};
    for (const [name, table] of Object.entries(tables)) out[name] = (await db.select({ n: count() }).from(table))[0]!.n;
    return out;
  }

  beforeAll(async () => {
    s = await bootApm();
    const now = Date.now();
    await s.ok('POST', '/services', { body: { name: 'checkout' } });
    await s.opsvorn.ctx.db.insert(logs).values(
      stored.map((p, i) => ({
        ts: new Date(now - (i + 1) * 1000),
        status: i % 3 ? 'info' : 'error',
        service: i % 2 ? 'checkout' : 'payments',
        host: `web-${i % 3}`,
        message: p,
        attributes: { k: p, n: i, nested: { v: p } },
        tags: { env: 'prod' },
      })),
    );
    await s.opsvorn.ctx.db.insert(spans).values(
      Array.from({ length: 12 }, (_, i) => ({
        traceId: `trace-${i}`,
        spanId: `span-${i}`,
        service: i % 2 ? 'checkout' : 'payments',
        name: 'http.request',
        resource: i % 2 ? "GET /cart?q=' OR 1=1" : 'POST /pay; DROP TABLE spans',
        kind: 'server',
        startTime: new Date(now - (i + 1) * MIN),
        durationMs: 5 + i * 3,
        status: i % 4 === 0 ? 'error' : 'ok',
        isEntry: true,
        httpStatus: i % 4 === 0 ? 500 : 200,
      })),
    );
  }, 120_000);

  afterAll(async () => {
    await s?.opsvorn.close();
  });

  it('returns hostile literals and {{params}} verbatim', async () => {
    const r = rng(SEED + 4);
    const values = [...PAYLOADS, ...Array.from({ length: 80 }, (_, i) => randomPayload(r, `ZqR${i}k`))];
    for (const v of values) {
      const params = paramsFor(v);
      const x = expand(v, params);
      const res = await q(`SELECT ${lit(v)} AS a, {{p}} AS b, length(${lit(v)}) AS n, '[{{p}}]' AS c`, { params });
      expect(res.rows.length, show(v)).toBe(1);
      const [a, b, n, c] = res.rows[0]!;
      expect(a, show(v)).toBe(x);
      expect(b, show(v)).toBe(v);
      expect(Number(n), show(v)).toBe([...x].length);
      expect(c, show(v)).toBe(`[${v}]`);
    }
  });

  it('keeps hostile output names for the result only', async () => {
    const res = await q('SELECT 1 AS "--", 2 AS "/*", 3 AS "*/", 4 AS ";", 5 AS "\'; DROP TABLE logs; --", \'--\' AS a, \'/*\' AS b, \';\' AS c');
    expect(res.columns.map((c) => c.name)).toEqual(['--', '/*', '*/', ';', "'; DROP TABLE logs; --", 'a', 'b', 'c']);
    expect(res.rows).toEqual([[1, 2, 3, 4, 5, '--', '/*', ';']]);
  });

  it('finds rows by hostile values without changing anything', async () => {
    const before = await counts();
    for (const v of stored) {
      // a literal that names {{params}} is expanded, so only plain ones can match the stored text
      const where = namesIn(v).length ? 'message = {{p}}' : `message = ${lit(v)} AND message = {{p}}`;
      const res = await q(`SELECT count(*) AS n, min(json_extract(attributes, 'nested.v')) AS nested FROM logs WHERE ${where}`, { params: paramsFor(v) });
      const [n, nested] = res.rows[0]!;
      expect(Number(n), show(v)).toBeGreaterThanOrEqual(1);
      expect(nested, show(v)).toBe(v);
    }
    const like = await q("SELECT count(*) AS n FROM spans WHERE resource LIKE '%DROP TABLE%' OR resource LIKE {{p}}", { params: { p: "%' OR 1=1" } });
    expect(Number(like.rows[0]![0])).toBe(12);
    const inside = await q("SELECT count(*) AS n FROM spans WHERE resource LIKE '%{{q}}%'", { params: { q: 'DROP TABLE spans' } });
    expect(Number(inside.rows[0]![0])).toBe(6);
    expect(await counts()).toEqual(before);
  });

  it('rejects disguised statements before the database sees them', async () => {
    const before = await counts();
    for (const text of [
      'SELECT 1; DROP TABLE logs',
      'SELECT 1 AS a\uff1b DELETE FROM logs',
      "SELECT '1' AS a; DELETE FROM logs; --'",
      'SELECT 1 AS a /* */ ; TRUNCATE logs',
      'WITH d AS (DELETE FROM logs RETURNING *) SELECT * FROM d',
      'SELECT * FROM logs FOR UPDATE',
      'SELECT * INTO copy_of_logs FROM logs',
      "SELECT set_config('default_transaction_read_only', 'off', false) AS a",
      'SELECT pg_sleep(5) AS a',
    ]) {
      await expect(q(text), show(text)).rejects.toBeInstanceOf(SqlError);
    }
    const ok = await q('SELECT 1 AS a -- ; DROP TABLE logs');
    expect(ok.rows).toEqual([[1]]);
    expect(await counts()).toEqual(before);
  });

  it('runs random grammar-built queries: results or user-facing errors, never a write', async () => {
    const r = rng(SEED + 5);
    const before = await counts();
    let ok = 0;
    let rejected = 0;
    let failed = 0;
    for (let i = 0; i < 400; i++) {
      const text = randomSelect(r);
      const p = randomPayload(r, `ZqD${i}k`);
      try {
        const res = await q(text, { params: { p }, timeoutMs: 10_000, limit: 200 });
        expect(res.rows.length, show(text)).toBeLessThanOrEqual(200);
        for (const row of res.rows) expect(row.length, show(text)).toBe(res.columns.length);
        ok++;
      } catch (err) {
        if (err instanceof SqlError) rejected++;
        else if (err instanceof ExplorerError && err.code === 'invalid') failed++;
        else if (err instanceof ExplorerError && err.code === 'too_costly') failed++;
        else if (err instanceof HttpError) throw new Error(`seed ${SEED + 5} #${i}: ${show(text)} -> HTTP ${err.statusCode} ${err.message}`);
        else throw new Error(`seed ${SEED + 5} #${i}: ${show(text)} threw ${(err as Error)?.stack ?? String(err)}`);
      }
    }
    expect(await counts()).toEqual(before);
    // most generated queries are valid; the rest fail cleanly
    expect(ok, `ok ${ok}, rejected ${rejected}, failed ${failed}`).toBeGreaterThan(150);
  }, 240_000);
});
