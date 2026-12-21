// The functions of the Data explorer dialect. The compiler implements each one explicitly (see
// calls.ts); this list is what the dialect accepts, and it doubles as the editor's function
// reference and autocomplete source.

export type FunctionKind = 'aggregate' | 'window' | 'scalar';

export interface FunctionDoc {
  name: string;
  kind: FunctionKind;
  group: 'Aggregate' | 'Percentile' | 'Window' | 'Conditional' | 'Math' | 'Text' | 'Regex' | 'Time' | 'JSON' | 'Conversion';
  signature: string;
  description: string;
  /** Argument count (count(*) counts as one). */
  min: number;
  max: number;
  aliases?: string[];
  /** Accepts `*` as its argument (count). */
  star?: boolean;
  /** Accepts DISTINCT (aggregates). */
  distinct?: boolean;
  /** Needs WITHIN GROUP (ORDER BY …). */
  withinGroup?: boolean;
  /** An aggregate that cannot be used with OVER. */
  noWindow?: boolean;
}

const MANY = 100;

function fn(kind: FunctionKind, group: FunctionDoc['group'], name: string, signature: string, description: string, min: number, max: number, extra: Partial<FunctionDoc> = {}): FunctionDoc {
  return { kind, group, name, signature, description, min, max, ...extra };
}

const agg = (name: string, signature: string, description: string, min: number, max: number, extra?: Partial<FunctionDoc>) => fn('aggregate', 'Aggregate', name, signature, description, min, max, extra);
const pct = (name: string, signature: string, description: string, min: number, max: number, extra?: Partial<FunctionDoc>) => fn('aggregate', 'Percentile', name, signature, description, min, max, { noWindow: true, ...extra });
const win = (name: string, signature: string, description: string, min: number, max: number) => fn('window', 'Window', name, signature, description, min, max);
const sc = (group: FunctionDoc['group'], name: string, signature: string, description: string, min: number, max: number, extra?: Partial<FunctionDoc>) => fn('scalar', group, name, signature, description, min, max, extra);

export const FUNCTIONS: FunctionDoc[] = [
  // aggregates
  agg('count', 'count(*) · count(x) · count(DISTINCT x)', 'Rows, or non-null values of x', 1, 1, { star: true, distinct: true }),
  agg('sum', 'sum(x)', 'Sum of numbers or intervals', 1, 1, { distinct: true }),
  agg('avg', 'avg(x)', 'Average of numbers or intervals', 1, 1, { distinct: true, aliases: ['mean'] }),
  agg('min', 'min(x)', 'Smallest value', 1, 1),
  agg('max', 'max(x)', 'Largest value', 1, 1),
  agg('count_if', 'count_if(condition)', 'Rows where the condition is true', 1, 1),
  agg('sum_if', 'sum_if(x, condition)', 'Sum of x over rows where the condition is true', 2, 2),
  agg('avg_if', 'avg_if(x, condition)', 'Average of x over rows where the condition is true', 2, 2),
  agg('count_distinct', 'count_distinct(x)', 'Distinct non-null values of x', 1, 1, { aliases: ['approx_count_distinct'], noWindow: true }),
  agg('stddev', 'stddev(x)', 'Sample standard deviation', 1, 1, { aliases: ['stddev_samp'] }),
  agg('stddev_pop', 'stddev_pop(x)', 'Population standard deviation', 1, 1),
  agg('variance', 'variance(x)', 'Sample variance', 1, 1, { aliases: ['var_samp'] }),
  agg('var_pop', 'var_pop(x)', 'Population variance', 1, 1),
  agg('string_agg', 'string_agg(x, separator)', 'Values joined into one text', 2, 2, { distinct: true }),
  agg('bool_and', 'bool_and(condition)', 'True when the condition holds for every row', 1, 1, { aliases: ['every'] }),
  agg('bool_or', 'bool_or(condition)', 'True when the condition holds for any row', 1, 1),
  agg('first', 'first(x, by)', 'Value of x on the row with the smallest `by`', 2, 2, { noWindow: true }),
  agg('last', 'last(x, by)', 'Value of x on the row with the largest `by`', 2, 2, { noWindow: true }),
  agg('array_agg', 'array_agg(x)', 'Values collected into a JSON array', 1, 1, { distinct: true, aliases: ['json_agg'] }),

  // percentiles
  pct('percentile', 'percentile(x, 0.95) · percentile(x, 95)', 'Interpolated percentile of numbers or intervals', 2, 2),
  pct('median', 'median(x)', 'Interpolated median (p50)', 1, 1),
  pct('p95', 'p50(x) · p75(x) · p90(x) · p95(x) · p99(x) · p999(x)', 'Shorthand percentiles: pNN(x) is percentile(x, NN)', 1, 1),
  pct('percentile_cont', 'percentile_cont(0.95) WITHIN GROUP (ORDER BY x)', 'Interpolated percentile (standard SQL form)', 1, 1, { withinGroup: true }),
  pct('percentile_disc', 'percentile_disc(0.95) WITHIN GROUP (ORDER BY x)', 'First value at or above the percentile', 1, 1, { withinGroup: true }),
  pct('mode', 'mode() WITHIN GROUP (ORDER BY x)', 'Most frequent value', 0, 0, { withinGroup: true }),

  // window functions
  win('row_number', 'row_number() OVER (…)', 'Row number within the partition, from 1', 0, 0),
  win('rank', 'rank() OVER (…)', 'Rank with gaps', 0, 0),
  win('dense_rank', 'dense_rank() OVER (…)', 'Rank without gaps', 0, 0),
  win('percent_rank', 'percent_rank() OVER (…)', 'Relative rank from 0 to 1', 0, 0),
  win('cume_dist', 'cume_dist() OVER (…)', 'Cumulative distribution from 0 to 1', 0, 0),
  win('ntile', 'ntile(n) OVER (…)', 'Bucket number from 1 to n', 1, 1),
  win('lag', 'lag(x[, offset[, default]]) OVER (…)', 'Value of x on an earlier row', 1, 3),
  win('lead', 'lead(x[, offset[, default]]) OVER (…)', 'Value of x on a later row', 1, 3),
  win('first_value', 'first_value(x) OVER (…)', 'First value in the window frame', 1, 1),
  win('last_value', 'last_value(x) OVER (…)', 'Last value in the window frame', 1, 1),
  win('nth_value', 'nth_value(x, n) OVER (…)', 'n-th value in the window frame', 2, 2),

  // conditional
  sc('Conditional', 'coalesce', 'coalesce(a, b, …)', 'First non-null argument', 1, MANY, { aliases: ['nvl', 'ifnull'] }),
  sc('Conditional', 'nullif', 'nullif(a, b)', 'NULL when a = b, else a', 2, 2),
  sc('Conditional', 'greatest', 'greatest(a, b, …)', 'Largest argument', 1, MANY),
  sc('Conditional', 'least', 'least(a, b, …)', 'Smallest argument', 1, MANY),
  sc('Conditional', 'if', 'if(condition, then[, else])', 'then when the condition is true, else otherwise', 2, 3, { aliases: ['iif'] }),

  // math
  sc('Math', 'abs', 'abs(x)', 'Absolute value', 1, 1),
  sc('Math', 'ceil', 'ceil(x)', 'Smallest integer ≥ x', 1, 1, { aliases: ['ceiling'] }),
  sc('Math', 'floor', 'floor(x)', 'Largest integer ≤ x', 1, 1),
  sc('Math', 'sign', 'sign(x)', '-1, 0 or 1', 1, 1),
  sc('Math', 'sqrt', 'sqrt(x)', 'Square root', 1, 1),
  sc('Math', 'cbrt', 'cbrt(x)', 'Cube root', 1, 1),
  sc('Math', 'exp', 'exp(x)', 'e to the power x', 1, 1),
  sc('Math', 'ln', 'ln(x)', 'Natural logarithm', 1, 1),
  sc('Math', 'log', 'log(x) · log(base, x)', 'Base-10 logarithm, or logarithm in a base', 1, 2),
  sc('Math', 'log10', 'log10(x)', 'Base-10 logarithm', 1, 1),
  sc('Math', 'power', 'power(x, y)', 'x to the power y', 2, 2, { aliases: ['pow'] }),
  sc('Math', 'pi', 'pi()', 'π', 0, 0),
  sc('Math', 'round', 'round(x[, digits])', 'Rounded to the nearest integer or to `digits` decimals', 1, 2),
  sc('Math', 'trunc', 'trunc(x[, digits])', 'Truncated toward zero', 1, 2, { aliases: ['truncate'] }),
  sc('Math', 'mod', 'mod(x, y)', 'Remainder of x / y (NULL when y = 0)', 2, 2),
  sc('Math', 'div', 'div(x, y)', 'Integer quotient of x / y (NULL when y = 0)', 2, 2),

  // text
  sc('Text', 'lower', 'lower(text)', 'Lower case', 1, 1),
  sc('Text', 'upper', 'upper(text)', 'Upper case', 1, 1),
  sc('Text', 'length', 'length(text)', 'Number of characters', 1, 1, { aliases: ['char_length', 'character_length', 'len'] }),
  sc('Text', 'trim', 'trim(text[, characters])', 'Removes spaces (or the characters) at both ends', 1, 2, { aliases: ['btrim'] }),
  sc('Text', 'ltrim', 'ltrim(text[, characters])', 'Removes spaces (or the characters) at the start', 1, 2),
  sc('Text', 'rtrim', 'rtrim(text[, characters])', 'Removes spaces (or the characters) at the end', 1, 2),
  sc('Text', 'substr', 'substr(text, start[, length])', 'Part of the text, from 1-based start', 2, 3, { aliases: ['substring'] }),
  sc('Text', 'replace', 'replace(text, from, to)', 'Replaces every occurrence', 3, 3),
  sc('Text', 'concat', 'concat(a, b, …)', 'Joins values as text (NULLs are skipped)', 1, MANY),
  sc('Text', 'concat_ws', 'concat_ws(separator, a, b, …)', 'Joins values with a separator', 2, MANY),
  sc('Text', 'left', 'left(text, n)', 'First n characters', 2, 2),
  sc('Text', 'right', 'right(text, n)', 'Last n characters', 2, 2),
  sc('Text', 'lpad', 'lpad(text, length[, fill])', 'Pads at the start to the length', 2, 3),
  sc('Text', 'rpad', 'rpad(text, length[, fill])', 'Pads at the end to the length', 2, 3),
  sc('Text', 'split_part', 'split_part(text, delimiter, n)', 'n-th field (negative counts from the end)', 3, 3),
  sc('Text', 'strpos', 'strpos(text, substring)', '1-based position of the substring, 0 when absent', 2, 2),
  sc('Text', 'starts_with', 'starts_with(text, prefix)', 'True when text starts with prefix', 2, 2),
  sc('Text', 'ends_with', 'ends_with(text, suffix)', 'True when text ends with suffix', 2, 2),
  sc('Text', 'contains', 'contains(text, substring)', 'True when text contains the substring', 2, 2),
  sc('Text', 'md5', 'md5(text)', 'MD5 hash as hex', 1, 1),
  sc('Text', 'reverse', 'reverse(text)', 'Characters in reverse order', 1, 1),
  sc('Text', 'initcap', 'initcap(text)', 'First letter of each word in upper case', 1, 1),
  sc('Text', 'to_char', "to_char(x, 'YYYY-MM-DD HH24:MI')", 'Formats a timestamp, interval or number', 2, 2),

  // regular expressions
  sc('Regex', 'regexp_like', "regexp_like(text, pattern[, 'i'])", 'True when the text matches the regular expression', 2, 3, { aliases: ['regexp_matches'] }),
  sc('Regex', 'regexp_extract', 'regexp_extract(text, pattern[, group])', 'Text matched by a capture group (default 1, or the whole match without groups)', 2, 3),
  sc('Regex', 'regexp_replace', "regexp_replace(text, pattern, replacement[, 'gi'])", 'Replaces matches (g: every match, i: ignore case)', 3, 4),

  // time
  sc('Time', 'now', 'now()', 'Time the query started (the same instant everywhere in the query)', 0, 0),
  sc('Time', 'date_trunc', "date_trunc('hour', ts)", 'Truncates to second, minute, hour, day, week, month, quarter or year (UTC)', 2, 2),
  sc('Time', 'time_bucket', "time_bucket(interval '5 minutes', ts)", 'Start of the fixed-size bucket containing ts', 2, 2),
  sc('Time', 'bucket', "bucket(ts, interval '5 minutes')", 'Same as time_bucket with the arguments swapped', 2, 2),
  sc('Time', 'date_part', "date_part('hour', ts)", 'A field of a timestamp or interval, like EXTRACT', 2, 2),
  sc('Time', 'date_diff', "date_diff('minute', start, end)", 'Whole units from start to end (millisecond … week)', 3, 3, { aliases: ['datediff'] }),
  sc('Time', 'to_timestamp', 'to_timestamp(epoch_seconds)', 'Timestamp from Unix seconds', 1, 1),
  sc('Time', 'epoch', 'epoch(ts)', 'Unix seconds of a timestamp, or the seconds in an interval', 1, 1),
  sc('Time', 'date', 'date(ts)', 'Midnight (UTC) of the day', 1, 1),

  // JSON
  sc('JSON', 'json_extract', "json_extract(json, 'key.path')", "Same as json['key.path']", 2, 2, { aliases: ['json_get'] }),
  sc('JSON', 'json_typeof', 'json_typeof(json)', 'object, array, string, number, boolean or null', 1, 1),
  sc('JSON', 'json_array_length', 'json_array_length(json)', 'Length of a JSON array (NULL for other values)', 1, 1),
  sc('JSON', 'json_has', "json_has(json, 'key')", 'True when the object has the key (or the array has the string)', 2, 2),
  sc('JSON', 'json_contains', 'json_contains(json, \'{"a": 1}\')', 'True when the JSON contains the other JSON', 2, 2),
  sc('JSON', 'to_json', 'to_json(x)', 'Any value as JSON', 1, 1),

  // conversion
  sc('Conversion', 'to_number', 'to_number(text)', 'Number from text (NULL when it is not a number)', 1, 1),
  sc('Conversion', 'to_text', 'to_text(x)', 'Any value as text', 1, 1),
];

const BY_NAME = new Map<string, FunctionDoc>();
for (const d of FUNCTIONS) {
  BY_NAME.set(d.name, d);
  for (const a of d.aliases ?? []) BY_NAME.set(a, d);
}

const PERCENTILE_NAME = /^p(\d{1,2}|999|9999)$/;

/** The function a name refers to (aliases and pNN shorthands included). */
export function lookupFunction(name: string): FunctionDoc | undefined {
  return BY_NAME.get(name) ?? (PERCENTILE_NAME.test(name) ? BY_NAME.get('p95') : undefined);
}

/** The fraction of a pNN shorthand: p95 → 0.95, p999 → 0.999. */
export function percentileOf(name: string): number {
  const digits = PERCENTILE_NAME.exec(name)![1]!;
  return digits.length <= 2 ? Number(digits) / 100 : Number(`0.${digits}`);
}

/** Every accepted name, for suggestions. */
export function functionNames(): string[] {
  return [...BY_NAME.keys()];
}
