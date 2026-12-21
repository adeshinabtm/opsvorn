import { describe, expect, it } from 'vitest';
import {
  appExpressions,
  Budget,
  evalExpression,
  ExprError,
  expressionError,
  formatDate,
  formatNumber,
  parseDuration,
  parseExpression,
  renderDeep,
  renderTemplate,
  stringify,
  templateErrors,
  templateRefs,
} from '../src/shared/appbuilder-expr';
import { compileRegex, RegexError, regexTest } from '../src/shared/appbuilder-regex';
import * as workflows from '../src/shared/workflow-expr';

const scope = {
  alert: { id: 'a1', title: 'High CPU on web-1', severity: 'critical', labels: { env: 'prod', 'team.name': 'core' }, count: 3 },
  rows: [
    { id: 1, service: { name: 'api' }, ms: 120, status: 'ok' },
    { id: 2, service: { name: 'web' }, ms: 950, status: 'firing' },
    { id: 3, service: { name: 'api' }, ms: 610, status: 'firing' },
  ],
  n: 42,
  s: '15',
  empty: '',
  nothing: null,
  tags: ['a', 'b', 'a'],
};

const run = (src: string, extra: Record<string, unknown> = {}, budget?: Budget) => evalExpression(src, { ...scope, ...extra }, budget);

/** The ExprError message an expression fails with. */
function failure(src: string, budget?: Budget, extra: Record<string, unknown> = {}): string {
  try {
    run(src, extra, budget);
  } catch (err) {
    expect(err).toBeInstanceOf(ExprError);
    return (err as Error).message;
  }
  throw new Error(`expected ${src.slice(0, 80)} to fail`);
}

describe('app expressions: language', () => {
  it('evaluates objects, optional chaining, lambdas and method calls', () => {
    expect(run('{ title: alert.title, sev: alert.severity, n, }')).toEqual({ title: 'High CPU on web-1', sev: 'critical', n: 42 });
    expect(run("{ 'a b': 1, 2: [1, 2,], in: true }")).toEqual({ 'a b': 1, 2: [1, 2], in: true });
    expect(run("rows.filter(r => r.status == 'firing').map(r => r.id)")).toEqual([2, 3]);
    expect(run("rows.sortBy(r => r.ms, 'desc').map(r => r.id)")).toEqual([2, 3, 1]);
    expect(run('rows.map((r, i) => i * 10)')).toEqual([0, 10, 20]);
    expect(run('rows | map(r => r.service.name) | unique')).toEqual(['api', 'web']);
    expect(run("rows.groupBy('service.name').api.length")).toBe(2);
    expect(run('rows.countBy(r => r.status)')).toEqual({ ok: 1, firing: 2 });
    expect(run("rows.sumBy('ms')")).toBe(1680);
    expect(run('rows.find(r => r.ms > 500).id')).toBe(2);
    expect(run('rows.findIndex(r => r.ms > 900)')).toBe(1);
    expect(run('rows.some(r => r.ms > 900) and not rows.every(r => r.ms > 900)')).toBe(true);
    expect(run("rows.uniqueBy('service.name').length")).toBe(2);
    expect(run('rows.count(r => r.ms > 500)')).toBe(2);
    expect(run("rows | count('status', 'firing')")).toBe(2);
    expect(run('rows.map(r => rows.filter(o => o.ms < r.ms).length)')).toEqual([0, 2, 1]);
    expect(run("context.alert?.title ?? 'none'")).toBe('none');
    expect(run("alert?.['title']")).toBe('High CPU on web-1');
    expect(run('true ?.5 : 1')).toBe(0.5);
    expect(run('rows[-1].id + rows.0.id')).toBe(4);
    expect(run('n.formatNumber(1)')).toBe('42.0');
    expect(run("alert.labels['team.name']")).toBe('core');
  });

  it('has text, number, list, object and date helpers', () => {
    expect(run('formatNumber(1234567.891, 2)')).toBe('1,234,567.89');
    expect(formatNumber(-0.001, 2)).toBe('0.00');
    expect(run('[compactNumber(12345), compactNumber(999), compactNumber(2500000, 2)]')).toEqual(['12.3K', '999', '2.5M']);
    expect(run('[formatBytes(1536), formatBytes(10), formatBytes(1073741824)]')).toEqual(['1.5 KB', '10 B', '1 GB']);
    expect(run("[formatDuration(250), formatDuration(1500), formatDuration(200, 's'), formatDuration(2, 'h')]")).toEqual(['250ms', '1.5s', '3m 20s', '2h']);
    expect(run('[percentile([1, 2, 3, 4], 50), median([3, 1, 2]), percentile([], 90)]')).toEqual([2.5, 2, null]);
    expect(run("[clamp(15, 0, 10), pow(2, 10), sqrt(16), log(100, 10), toFixed(3.14159, 2)]")).toEqual([10, 1024, 4, 2, '3.14']);
    expect(run("['7'.padStart(3, '0'), 'ab'.padEnd(4, '.'), 'ab'.repeat(3), 'a\\nb'.lines(), 'a%20b'.urldecode()]")).toEqual(['007', 'ab..', 'ababab', ['a', 'b'], 'a b']);
    expect(run("['abc'.includes('b'), 'abc'.indexOf('c'), [1, 2].includes(2), tags.indexOf('b')]")).toEqual([true, 2, true, 1]);
    expect(run('[concat([1], [2, 3], 4), flatten([[1], [2, [3]]]), take([1, 2, 3], 2), drop([1, 2, 3])]')).toEqual([
      [1, 2, 3, 4],
      [1, 2, [3]],
      [1, 2],
      [2, 3],
    ]);
    expect(run('[range(3), range(1, 7, 2), range(3, 0, -1), chunk([1, 2, 3], 2)]')).toEqual([[0, 1, 2], [1, 3, 5], [3, 2, 1], [[1, 2], [3]]]);
    expect(run("[entries({ a: 1 }).map(e => e.key), fromEntries([['a', 1], { key: 'b', value: 2 }])]")).toEqual([['a'], { a: 1, b: 2 }]);
    expect(run("[merge({ a: 1 }, { b: 2 }), pick({ a: 1, b: 2 }, 'a'), omit({ a: 1, b: 2 }, ['a']), has(alert, 'id')]")).toEqual([{ a: 1, b: 2 }, { a: 1 }, { b: 2 }, true]);
    expect(run("[typeOf([]), typeOf({}), typeOf('x'), typeOf(nothing), isEmpty({}), isEmpty([0]), coalesce(nothing, '', 'x')]")).toEqual(['list', 'object', 'string', 'null', true, false, 'x']);
    expect(run("dateAdd('2024-01-01T00:00:00Z', '-15m')")).toBe('2023-12-31T23:45:00.000Z');
    expect(run("formatDate('2024-03-05T14:07:09.042Z', 'YYYY-MM-DD HH:mm:ss.SSS [UTC] ddd MMM h A')")).toBe('2024-03-05 14:07:09.042 UTC Tue Mar 2 PM');
    expect(formatDate('not a date')).toBe('');
    expect([parseDuration('1h 30m'), parseDuration('-2d'), parseDuration('1.5s'), parseDuration('10 ms'), parseDuration('5'), parseDuration('abc'), parseDuration(''), parseDuration('5x')]).toEqual([
      5400,
      -172800,
      1.5,
      0.01,
      5,
      null,
      null,
      null,
    ]);
  });

  it('keeps the workflows language meaning the same', () => {
    const PARITY = [
      'alert.title | upper',
      "alert.labels.env == 'prod' && alert.count > 2",
      "rows | pluck('ms') | max",
      "rows | where('status', 'firing') | count",
      "rows | sort('ms') | pluck('id') | join('-')",
      'alert.title | truncate(8)',
      'tags | unique | join',
      'n + s',
      's + n',
      "'a' ~ n ~ nothing",
      'n / 0',
      '-n % 5',
      "nothing | default('none')",
      'alert.count | percent',
      '1234.5678 | round(2)',
      '[1, 2, 3] | reverse | first',
      "'a,b,c' | split | last",
      "alert | keys | join('/')",
      'rows[1].service.name',
      "alert['labels']['team.name']",
      's == 15',
      "s === '15'",
      'nothing == null',
      "empty ? 'y' : 'n'",
      'not (n > 1) or n in [42]',
      "'CPU' in alert.title",
      'alert | json',
      'rows | first | pretty',
      'fromJson(\'{"a": [1, 2]}\').a | len',
      "if(n > 1, 'big', 'small')",
      'duration(3725)',
      'min(3, 1, 2)',
      'max([4, 8, 1])',
      'avg([1, 2])',
      "sum(rows | pluck('ms'))",
      "'abc' | matches('^a.c$')",
      "'x' | replace('x', 'y') | capitalize",
      "slice('hello', 1, 3)",
      "get(alert, 'labels.env')",
      "urlencode('a b&c')",
      'bool([])',
      "int('7.9')",
      "number('x')",
      "rows | sort('status') | pluck('status') | unique | join(', ')",
      "{{}} == {{}}".replaceAll('{{}}', '[1, 2]'),
      'tags | length',
      "'hello' | slice(-3) | upper",
      '[nothing, 1, empty] | compact',
      "rows.1['ms'] >= 950",
    ];
    for (const src of PARITY) expect(evalExpression(src, scope), src).toEqual(workflows.evalExpression(src, scope));
    const template = 'Alert {{ alert.title }} has {{ rows | len }} rows and {{ alert.labels }}';
    expect(renderTemplate(template, scope)).toBe(workflows.renderTemplate(template, scope));
    expect(stringify({ a: [1, 'x', null, undefined], b: undefined, d: new Date(0) })).toBe(workflows.stringify({ a: [1, 'x', null, undefined], b: undefined, d: new Date(0) }));
    expect(run('pretty({ a: [1, { b: [] }], c: {} })')).toBe(JSON.stringify({ a: [1, { b: [] }], c: {} }, null, 2));
  });

  it('renders templates and reports references and errors', () => {
    expect(renderTemplate('{{ n }}', scope)).toBe(42);
    expect(renderTemplate('n={{ n }} rows={{ rows.length }}', scope)).toBe('n=42 rows=3');
    expect(renderTemplate('{{ {a: {b: 1}} }}', scope)).toEqual({ a: { b: 1 } });
    expect(renderTemplate("{{ '}}' }}", scope)).toBe('}}');
    expect(renderDeep(JSON.parse('{"__proto__": {"x": 1}, "a": "{{ n }}", "b": ["{{ s }}!"]}'), scope)).toEqual({ a: 42, b: ['15!'] });
    const refs = templateRefs({ x: '{{ rows.map(r => r.service.name) }} {{ alert.labels.env }}', y: ['{{ query1.data[0].id }}'] });
    expect(refs).toEqual(expect.arrayContaining(['rows', 'alert.labels.env', 'query1.data.0.id']));
    expect(refs.some((r) => r.startsWith('r.'))).toBe(false);
    expect(templateErrors({ a: '{{ 1 + }}', b: ['ok', '{{ nope( }}'], c: '{{ fine }}' }).map((e) => e.path)).toEqual(['a', 'b[1]']);
    expect(appExpressions.check('{{ x => 1 }}')).toMatch(/list functions/);
    expect(appExpressions.check('{{ rows.map(r => r.id) }}')).toBeNull();
    expect(appExpressions.refs({ a: '{{ a.b }} {{ a.b }}' })).toEqual(['a.b']);
  });
});

describe('app expressions: sandbox escapes', () => {
  it('never reaches prototypes, constructors or host functions', () => {
    for (const src of [
      'constructor',
      'this',
      '__proto__',
      'alert.constructor',
      "alert['constructor']",
      'alert.__proto__',
      "rows['__proto__']",
      'rows.constructor.constructor',
      'alert.hasOwnProperty',
      'rows.map',
      "'x'.constructor",
      "alert['__proto__']['polluted']",
      "fromJson('{\"__proto__\": {\"a\": 1}}').__proto__",
      'prototype',
      'globalThis',
      'process',
      'window',
    ])
      expect(run(src), src).toBeUndefined();
    for (const src of [
      "constructor('return process')()",
      "alert.constructor.constructor('return process')()",
      "alert.constructor('x')",
      'toString()',
      'valueOf(alert)',
      "hasOwnProperty('x')",
      "rows | constructor('x')",
      "Function('return 1')",
      "eval('1')",
      "require('fs')",
      "import('fs')",
      'alert.toString()',
      "'x'.toUpperCase()",
      'rows.push(1)',
      '__defineGetter__()',
    ])
      expect(expressionError(src), src).toBeTruthy();
    for (const src of ['{ __proto__: { polluted: 1 } }', "{ 'constructor': 1 }", "{ ['__proto__']: 1 }", '{ prototype }', 'rows.map(__proto__ => 1)', 'rows.map(constructor => constructor)'])
      expect(expressionError(src), src).toBeTruthy();
  });

  it('cannot pollute prototypes through library functions', () => {
    const results = [
      run("merge(fromJson('{\"__proto__\": {\"polluted\": 1}, \"a\": 1}'), { b: 2 })"),
      run("fromEntries([['__proto__', { polluted: 1 }], ['constructor', 1], { key: 'prototype', value: 1 }])"),
      run("rows.groupBy(r => '__proto__')"),
      run("rows.countBy(r => 'constructor')"),
      run("omit(fromJson('{\"__proto__\": {\"polluted\": 1}}'), 'x')"),
      run("pick(fromJson('{\"__proto__\": {\"polluted\": 1}}'), '__proto__')"),
    ];
    expect(results[0]).toEqual({ a: 1, b: 2 });
    expect(results[1]).toEqual({});
    expect(Object.keys(results[2] as object)).toEqual(['___proto__']);
    expect(results[3]).toEqual({ _constructor: 3 });
    expect(results[4]).toEqual({});
    expect(results[5]).toEqual({});
    for (const r of results) expect(Object.getPrototypeOf(r)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
  });

  it('only accepts lambdas as the function argument of list helpers', () => {
    expect(failure('x => x')).toMatch(/list functions/);
    expect(failure('(x) => x')).toMatch(/list functions/);
    expect(failure('[x => x]')).toMatch(/list functions/);
    expect(failure('{ f: x => x }')).toMatch(/list functions/);
    expect(failure("if(true, x => x, 1)")).toMatch(/does not take a function/);
    expect(failure('upper(x => x)')).toMatch(/does not take a function/);
    expect(failure('map(r => r.id, rows)')).toMatch(/first argument/);
    expect(failure('rows.map(r => r => 1)')).toMatch(/list functions/);
    expect(failure('rows.map(r => rows.map(q => q => 1))')).toMatch(/list functions/);
  });

  it('caps parse size and nesting', () => {
    expect(failure('1 + '.repeat(1100) + '1')).toMatch(/longer than 4000/);
    expect(failure('('.repeat(60) + '1' + ')'.repeat(60))).toMatch(/nested more than 48/);
    expect(failure('!'.repeat(60) + 'true')).toMatch(/nested more than 48/);
    expect(failure('-'.repeat(60) + '1')).toMatch(/nested more than 48/);
    expect(failure('['.repeat(60) + ']'.repeat(60))).toMatch(/nested more than 48/);
    expect(failure('{a:'.repeat(60) + '1' + '}'.repeat(60))).toMatch(/nested more than 48/);
    expect(failure('true ? '.repeat(60) + '1' + ' : 0'.repeat(60))).toMatch(/nested more than 48/);
    // Long flat chains are fine: they don't recurse.
    expect(run('1' + ' + 1'.repeat(900))).toBe(901);
    expect(run('n' + '.abs()'.repeat(500))).toBe(42);
  });

  it('caps work, time, text, lists and allocation', () => {
    expect(failure('range(1e9)')).toMatch(/List would be longer/);
    expect(failure("repeat('x', 1e9)")).toMatch(/Text would be longer/);
    expect(failure("padStart('x', 1e9)")).toMatch(/Text would be longer/);
    expect(failure("range(100000).join(repeat('x', 100))")).toMatch(/Text would be longer/);
    expect(failure("repeat('ab', 50000).replace('a', repeat('x', 30))")).toMatch(/Text would be longer/);
    expect(failure("repeat('ab', 400000).replace('a', 'xyz')")).toMatch(/too much work/);
    expect(failure("repeat('a,', 150000).split(',')")).toMatch(/List would be longer/);
    expect(failure("concat(range(100000), range(100000))")).toMatch(/List would be longer/);
    expect(failure('range(100000) + range(100000)')).toMatch(/List would be longer/);
    expect(failure("repeat('x', 600000) ~ repeat('y', 600000)")).toMatch(/Text would be longer/);
    expect(failure('range(100000).map(i => range(100000).map(j => j))')).toMatch(/too much work/);
    expect(failure("range(1000).map(i => repeat('x', 100000))", new Budget({ maxSteps: 1e9, timeoutMs: 10_000 }))).toMatch(/builds too much data/);
    const started = Date.now();
    expect(failure('range(100000).map(i => range(1000).map(j => j * i).length)', new Budget({ timeoutMs: 20, maxSteps: 1e12, maxAlloc: 1e12 }))).toMatch(/took longer than 20 ms/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('keeps shared structures from blowing up when turned into text or compared', () => {
    const deep = (seed: string) => `[${seed}]${Array.from({ length: 40 }, (_, i) => `.map(x${i} => [x${i}, x${i}])`).join('')}`;
    const started = Date.now();
    expect(failure(`json(${deep('1')})`)).toMatch(/too much work|longer than/);
    expect(failure(`${deep('1')} == ${deep('2')}`)).toMatch(/too much work|longer than/);
    expect(failure(`'x' ~ ${deep('1')}`)).toMatch(/too much work|longer than/);
    expect(failure(`unique(${deep('1')})`)).toMatch(/too much work|longer than/);
    expect(() => renderTemplate(`a {{ ${deep('1')} }}`, scope)).toThrow(ExprError);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('runs regular expressions in linear time', () => {
    const started = Date.now();
    expect(run("matches(repeat('a', 50000) ~ '!', '^(a+)+$')")).toBe(false);
    expect(run("matches(repeat('a', 50000), '^(a|aa)*$')")).toBe(true);
    expect(run("matches(repeat('ab', 20000), '(.*a){10}x')")).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(failure("matches('aa', '(a)\\\\1')")).toMatch(/Invalid pattern.*Backreferences/);
    expect(failure("matches('a', '(?=a)')")).toMatch(/Lookahead/);
    expect(run("matches('ERROR: disk', '^error', 'i')")).toBe(true);
    // The match work is charged: a tight budget stops a long match.
    expect(failure("matches(repeat('a', 100000), '(a|b|c|d)*x')", new Budget({ maxSteps: 5000 }))).toMatch(/too much work/);
  });

  it('turns host failures into expression errors', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(failure('json(c)', undefined, { c: cyclic })).toMatch(/nested too deeply/);
    expect(() => parseExpression('rows.')).toThrow(ExprError);
    expect(run('json(f)', { f: () => 1 })).toBe('null');
  });
});

describe('linear-time regex', () => {
  const CASES: Array<[string, string, string[]]> = [
    ['^abc$', '', ['abc', 'abcd', 'xabc', '']],
    ['a.c', '', ['abc', 'a\nc', 'ac']],
    ['a.c', 's', ['a\nc', 'a\rc']],
    ['^b', 'm', ['a\nb', 'ab', 'b']],
    ['a$', 'm', ['a\nb', 'ba', 'ab']],
    ['colou?r', 'i', ['COLOR', 'Colour', 'colouur']],
    ['\\d{3}-\\d{4}', '', ['555-1234', '55-1234', 'x5551-12345']],
    ['^[a-f0-9]{2,4}$', 'i', ['AB', 'abcde', 'g1', '0f0f']],
    ['[^\\s]+@[\\w.-]+', '', ['me@example.com', 'no at', '@x']],
    ['\\bcat\\b', '', ['cat', 'concat', 'the cat sat', 'cats']],
    ['\\Bcat', '', ['concat', 'cat']],
    ['(?:ab)+c', '', ['ababc', 'ac', 'abab']],
    ['(?<word>\\w+)\\s(\\w+)', '', ['hello world', 'hello']],
    ['a{2}', '', ['a', 'aa']],
    ['a{2,}', '', ['a', 'aaaa']],
    ['^a{1,3}$', '', ['a', 'aaa', 'aaaa', '']],
    ['x*?y', '', ['xxy', 'y', 'x']],
    ['^(error|warn(ing)?)\\b', 'i', ['ERROR: x', 'warning', 'warns', 'info']],
    ['[\\d.]+ms', '', ['took 12.5ms', 'ms']],
    ['\\x41\\u0042', '', ['AB', 'ab']],
    ['[\\]\\-]', '', [']', '-', 'a']],
    ['^$', '', ['', 'a']],
    ['a|b|', '', ['', 'c']],
    ['^\\.$', '', ['.', 'a']],
    ['[a-z]+', 'i', ['ABC', '123']],
    ['\\W', '', ['a', '!']],
    ['\\S\\D', '', ['a1', 'ab', ' a']],
    ['()*a', '', ['a', 'b']],
    ['\\t\\n', '', ['\t\n', 'tn']],
    ['^\\w+$', '', ['héllo', 'hello']],
    ['[^a]', 'i', ['A', 'b']],
    ['[\\w-]+', '', ['-', '%']],
    ['a{,2}', '', ['a{,2}', 'aa']],
    ['x{', '', ['x{', 'x']],
    ['[]', '', ['', 'a']],
    ['[^]', '', ['', '\n']],
    ['(a|ab)(c|bcd)(d*)$', '', ['abcd', 'abc', 'ab']],
    ['^(?:(?:a|b)*c)+$', '', ['abcbac', 'abab', 'c']],
    ['\\s+$', '', ['trailing  ', 'none']],
    ['[A-Z][a-z]+ [A-Z]', '', ['High CPU', 'high cpu']],
    ['^\\$\\d+(\\.\\d\\d)?$', '', ['$100', '$100.50', '$100.5']],
  ];

  it('agrees with JavaScript RegExp', () => {
    for (const [pattern, flags, inputs] of CASES) {
      const program = compileRegex(pattern, flags);
      for (const input of inputs) expect(regexTest(program, input), `/${pattern}/${flags} on ${JSON.stringify(input)}`).toBe(new RegExp(pattern, flags).test(input));
    }
  });

  it('rejects what it does not support and malformed patterns', () => {
    for (const p of ['(a)\\1', '\\k<x>', '(?=a)', '(?!a)', '(?<=a)', '(?<!a)', 'a**', '*a', '+', '(', 'a)', '[a', 'a{2,1}', '[z-a]', 'a{1000}', '^*', '\\b+', '(?x)', '\\']) {
      expect(() => compileRegex(p), p).toThrow(RegexError);
    }
    expect(() => compileRegex('a'.repeat(501))).toThrow(/limited to 500/);
    expect(() => compileRegex('((a{100}){100}){100}')).toThrow(/too complex/);
    expect(() => compileRegex('a', 'y')).toThrow(/Unsupported flags/);
  });

  it('stays linear on patterns that make backtracking engines explode', () => {
    const started = Date.now();
    const input = `${'a'.repeat(100_000)}!`;
    for (const p of ['^(a+)+$', '^(a|a)*$', '^(a|aa)+$', '(x+x+)+y', '^(\\w+\\s?)*$']) expect(regexTest(compileRegex(p), input), p).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('reports its work so callers can stop it', () => {
    let work = 0;
    regexTest(compileRegex('(a|b)*c'), 'ab'.repeat(10_000), (n) => (work += n));
    expect(work).toBeGreaterThan(20_000);
    expect(() =>
      regexTest(compileRegex('(a|b)*c'), 'ab'.repeat(10_000), () => {
        throw new Error('stop');
      }),
    ).toThrow('stop');
  });
});
