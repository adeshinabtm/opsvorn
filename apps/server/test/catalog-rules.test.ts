// Scorecard rule language: parsing, evaluation over entity facts, failure messages and validation.
import { describe, expect, it } from 'vitest';
import { FACT_PATHS } from '../src/shared/catalog';
import { evaluateRule, globMatch, MAX_RULE_LENGTH, parseRule, RuleSyntaxError, rulePaths, validateRule } from '../src/shared/catalog-rules';

const facts = {
  kind: 'service',
  name: 'payments-api',
  owner: 'payments',
  tier: 'critical',
  lifecycle: 'Production',
  runbook: '',
  languages: ['go', 'python'],
  tags: ['env:prod', 'Team:Payments'],
  oncall: { service: 'Payments On-call', people: 2 },
  apm: null,
  monitors: { count: 3, paging: 1, latency: 1, errors: 0 },
};

const run = (expr: string) => evaluateRule(expr, facts).outcome;

describe('rule evaluation', () => {
  it('combines comparisons, lists and boolean operators', () => {
    expect(run('has(owner) and tier in ["critical", "high"]')).toBe('pass');
    expect(run('tier in ["low"] or monitors.paging > 0')).toBe('pass');
    expect(run('monitors.latency > 0 && monitors.errors > 0')).toBe('fail');
    expect(run('!(monitors.errors > 0) || false')).toBe('pass');
    expect(run('not has(runbook)')).toBe('pass');
    expect(run('monitors.count >= 3 and monitors.count <= 3 and monitors.count != 4')).toBe('pass');
    expect(run('kind = "service"')).toBe('pass');
    expect(run('-1 < monitors.count')).toBe('pass');
  });

  it('treats missing values as null and never orders them', () => {
    expect(run('apm == null or apm.p95 < 800')).toBe('pass');
    expect(run('apm.p95 < 800')).toBe('fail');
    expect(run('apm.p95 >= 800')).toBe('fail');
    expect(run('has(apm)')).toBe('fail');
    expect(run('nothing.here == null')).toBe('pass');
    // Path lookups do not reach into prototypes.
    expect(run('constructor == null and toString == null')).toBe('pass');
  });

  it('matches strings and lists case-insensitively, except ==', () => {
    expect(run('name matches "PAYMENTS-*"')).toBe('pass');
    expect(run('name matches "pay?ents-api"')).toBe('pass');
    expect(run('name startsWith "pay" and name endsWith "API"')).toBe('pass');
    expect(run('tags contains "team:payments"')).toBe('pass');
    expect(run('tags matches "env:*"')).toBe('pass');
    expect(run('"go" in languages')).toBe('pass');
    expect(run('lifecycle == "production"')).toBe('fail');
    expect(run('lower(lifecycle) == "production"')).toBe('pass');
    expect(run('upper(languages) contains "GO"')).toBe('pass');
    expect(run('oncall contains "people"')).toBe('pass');
  });

  it('counts strings, lists and objects', () => {
    expect(run('len(tags) == 2 and count(languages) == 2')).toBe('pass');
    expect(run('len(name) == 12')).toBe('pass');
    expect(run('len(monitors) == 4')).toBe('pass');
    expect(run('len(apm) == 0')).toBe('pass');
  });

  it('explains failures with the values it read', () => {
    expect(evaluateRule('has(runbook) and monitors.errors > 0', facts)).toEqual({ outcome: 'fail', message: 'runbook is empty, monitors.errors is 0' });
    expect(evaluateRule('apm.p95 < 800', facts).message).toBe('apm.p95 is none');
    expect(evaluateRule('false', facts).message).toBe('The expression is false');
    expect(evaluateRule('tier ==', facts)).toEqual({ outcome: 'error', message: 'Unexpected end of expression' });
  });
});

describe('rule parsing', () => {
  it('reports syntax errors with positions', () => {
    const bad: [string, string, number][] = [
      ['owner == "x', 'Unterminated string', 9],
      ['owner # 1', 'Unexpected character "#"', 6],
      ['tier == 1 == 2', 'Comparisons cannot be chained: combine them with and/or', 10],
      ['frob(owner)', 'Unknown function "frob" (use has, exists, len, count, lower, upper)', 0],
      ['has(owner, tier)', 'has() takes one argument', 0],
      ['owner and', 'Unexpected end of expression', 9],
      ['apm. > 1', 'Expected a field name after "."', 5],
      ['(owner', 'Expected ")"', 6],
      ['owner and or', 'Unexpected "or"', 10],
      ['   ', 'Enter an expression', 0],
    ];
    for (const [src, message, position] of bad) {
      let err: unknown;
      try {
        parseRule(src);
      } catch (e) {
        err = e;
      }
      expect(err, src).toBeInstanceOf(RuleSyntaxError);
      expect({ src, message: (err as RuleSyntaxError).message, position: (err as RuleSyntaxError).position }).toEqual({ src, message, position });
    }
  });

  it('caps length, nesting and list size', () => {
    expect(() => parseRule(`owner == "${'x'.repeat(MAX_RULE_LENGTH)}"`)).toThrow(/limited to 500 characters/);
    expect(() => parseRule(`${'('.repeat(40)}owner${')'.repeat(40)}`)).toThrow(/nested too deeply/);
    expect(() => parseRule(`${'not '.repeat(40)}owner`)).toThrow(/nested too deeply/);
    expect(() => parseRule(`tier in [${Array.from({ length: 101 }, (_, i) => i).join(',')}]`)).toThrow(/at most 100 items/);
    expect(() => parseRule(`tier in [${Array.from({ length: 100 }, (_, i) => i).join(',')}]`)).not.toThrow();
  });

  it('lists the fact paths an expression reads', () => {
    expect(rulePaths(parseRule('has(owner) and (apm.p95 < 800 or owner == "x") and tier in [lifecycle]'))).toEqual(['owner', 'apm.p95', 'tier', 'lifecycle']);
  });

  it('validates syntax and unknown facts', () => {
    expect(validateRule('has(owner) and monitors.paging > 0', FACT_PATHS)).toEqual({ ok: true, error: null, position: null, unknownPaths: [] });
    expect(validateRule('monitors.pages > 0 or apm.p50 < 3', FACT_PATHS).unknownPaths).toEqual(['monitors.pages', 'apm.p50']);
    expect(validateRule('monitors.pages > 0').unknownPaths).toEqual([]);
    expect(validateRule('has(', FACT_PATHS)).toMatchObject({ ok: false, error: 'Unexpected end of expression', position: 4 });
  });
});

describe('globMatch', () => {
  it('matches * and ? without regular expressions', () => {
    expect(globMatch('*', '')).toBe(true);
    expect(globMatch('a*b*c', 'aXXbYYc')).toBe(true);
    expect(globMatch('a*b*c', 'aXXbYY')).toBe(false);
    expect(globMatch('?', '')).toBe(false);
    expect(globMatch('*.prod', 'api.PROD')).toBe(true);
    expect(globMatch('[a]', '[a]')).toBe(true);
    expect(globMatch('a.c', 'abc')).toBe(false);
  });

  it('stays fast on pathological patterns', () => {
    const started = performance.now();
    expect(globMatch(`${'*a'.repeat(50)}b`, 'a'.repeat(5000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
