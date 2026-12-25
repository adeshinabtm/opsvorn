// Pure parts of feature flags: hashing and bucketing, the evaluator and its operators, validation,
// the experiment statistics, and parity between the server evaluator and the browser/Node SDK.
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { flagsSdk, flagsSdkSource } from '../src/flags/sdk';
import { validateSteps } from '../src/flags/rollouts';
import { chiSquareSf, normalCdf, normalQuantile, sampleRatioTest, studentTQuantile, twoProportionTest, welchTest } from '../src/flags/stats';
import {
  CONDITION_OPS,
  ROLLOUT_SCALE,
  diffEnvConfig,
  evaluateFlag,
  flagBucket,
  flagHash,
  normalizeEnvConfig,
  parseSemver,
  compareSemver,
  rolloutServe,
  singleServedVariation,
  validateCondition,
  validateEnvConfig,
  validateVariations,
  type ConditionOp,
  type FlagCondition,
  type FlagDefinition,
  type FlagsSnapshot,
  type SegmentDefinition,
} from '../src/shared/flags';
import { def, rng, snapshot } from './flags-helpers';

const cond = (attribute: string, op: ConditionOp, values: string[], negate?: boolean): FlagCondition => ({ attribute, op, values, ...(negate ? { negate } : {}) });

/** A flag with one rule serving "on" when `c` matches, "off" otherwise. */
function ruleFlag(c: FlagCondition): FlagsSnapshot {
  return snapshot([def('f', { fallthrough: { variation: 'off' }, rules: [{ id: 'r1', conditions: [c], serve: { variation: 'on' } }] })]);
}
const matches = (c: FlagCondition, ctx: Record<string, unknown>, segments: SegmentDefinition[] = []) => {
  const snap = ruleFlag(c);
  for (const s of segments) snap.segments[s.key] = s;
  return evaluateFlag(snap, 'f', ctx).variant === 'on';
};

/** Loads a copy of the SDK into a fresh V8 context, the way a browser would run it. */
function loadSdk(source: string): any {
  const sandbox: Record<string, unknown> = {};
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'opsvorn-flags.js' });
  return (sandbox as any).OpsvornFlags;
}

describe('hashing and bucketing', () => {
  it('is deterministic, spreads units evenly and stays in range', () => {
    expect(flagHash('user-1')).toBe(flagHash('user-1'));
    expect(flagHash('user-1')).not.toBe(flagHash('user-2'));
    const counts = new Array(10).fill(0);
    for (let i = 0; i < 20_000; i++) {
      const b = flagBucket('checkout', 'salt', `user-${i}`);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(ROLLOUT_SCALE);
      counts[Math.floor(b / 10_000)]++;
    }
    // 10 equal buckets of 2000: a chi-square far beyond 9 degrees of freedom's 0.1% tail is a bias.
    const chi = counts.reduce((s, n) => s + (n - 2000) ** 2 / 2000, 0);
    expect(chi).toBeLessThan(27.9);
  });

  it('gives a different bucket per flag and salt', () => {
    const same = Array.from({ length: 200 }, (_, i) => flagBucket('a', 's', `u${i}`) === flagBucket('b', 's', `u${i}`)).filter(Boolean).length;
    expect(same).toBeLessThan(5);
    expect(flagBucket('a', 's1', 'u')).not.toBe(flagBucket('a', 's2', 'u'));
  });

  it('matches the SDK for any string, emoji and lone surrogates included', () => {
    const sdk = loadSdk(flagsSdkSource());
    for (const s of ['', 'a', 'user-42', 'ünïcødé', '日本語', '😀👍🏽', '\ud800', 'x\udc00y', 'a'.repeat(5000)]) {
      expect(sdk.hash(s)).toBe(flagHash(s));
      expect(sdk.bucket('flag', 'salt', s)).toBe(flagBucket('flag', 'salt', s));
    }
  });

  it('keeps units in a growing rollout: whoever had the new variation at 10% still has it at 20%', () => {
    const at = (percent: number) => snapshot([def('grow', { fallthrough: rolloutServe('on', 'off', percent) })]);
    const ten = at(10);
    const twenty = at(20);
    let inTen = 0;
    let inTwenty = 0;
    for (let i = 0; i < 5000; i++) {
      const ctx = { targetingKey: `u${i}` };
      const a = evaluateFlag(ten, 'grow', ctx).variant;
      const b = evaluateFlag(twenty, 'grow', ctx).variant;
      if (a === 'on') {
        inTen++;
        expect(b).toBe('on');
      }
      if (b === 'on') inTwenty++;
    }
    expect(inTen).toBeGreaterThan(400);
    expect(inTen).toBeLessThan(600);
    expect(inTwenty).toBeGreaterThan(900);
    expect(inTwenty).toBeLessThan(1100);
  });
});

describe('semantic versions', () => {
  it('parses short forms and orders pre-releases by SemVer 2.0 rules', () => {
    expect(parseSemver('v2')).toEqual({ major: 2, minor: 0, patch: 0, pre: [] });
    expect(parseSemver('1.2.3-rc.1+build.5')).toEqual({ major: 1, minor: 2, patch: 3, pre: ['rc', 1] });
    expect(parseSemver('1.2.3.4')).toBeNull();
    expect(parseSemver('1.0.0-')).toBeNull();
    const order = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.10.0'];
    for (let i = 0; i + 1 < order.length; i++) expect(compareSemver(parseSemver(order[i]!)!, parseSemver(order[i + 1]!)!)).toBe(-1);
    expect(compareSemver(parseSemver('1.0.0+a')!, parseSemver('1.0')!)).toBe(0);
  });
});

describe('evaluator', () => {
  it('serves the off variation when disabled and reports unknown flags and bad contexts', () => {
    const snap = snapshot([def('f', { enabled: false })]);
    expect(evaluateFlag(snap, 'f', {})).toMatchObject({ value: false, variant: 'off', reason: 'DISABLED' });
    expect(evaluateFlag(snap, 'nope', {})).toMatchObject({ value: undefined, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' });
    expect(evaluateFlag(snap, 'f', [] as unknown as Record<string, unknown>)).toMatchObject({ reason: 'ERROR', errorCode: 'INVALID_CONTEXT' });
  });

  it('checks individual targets before rules, and rules in order', () => {
    const snap = snapshot([
      def('f', {
        variations: [
          { key: 'a', value: 'A' },
          { key: 'b', value: 'B' },
          { key: 'c', value: 'C' },
        ],
        type: 'string',
        offVariation: 'a',
        fallthrough: { variation: 'a' },
        targets: [{ variation: 'c', values: ['vip'] }],
        rules: [
          { id: 'r1', conditions: [cond('plan', 'in', ['pro'])], serve: { variation: 'b' } },
          { id: 'r2', conditions: [cond('plan', 'in', ['pro', 'team'])], serve: { variation: 'c' } },
        ],
      }),
    ]);
    expect(evaluateFlag(snap, 'f', { targetingKey: 'vip', plan: 'pro' })).toMatchObject({ value: 'C', reason: 'TARGETING_MATCH' });
    expect(evaluateFlag(snap, 'f', { targetingKey: 'u1', plan: 'pro' })).toMatchObject({ value: 'B', reason: 'TARGETING_MATCH', ruleId: 'r1', ruleIndex: 0 });
    expect(evaluateFlag(snap, 'f', { key: 'u1', plan: 'team' })).toMatchObject({ value: 'C', ruleId: 'r2' });
    expect(evaluateFlag(snap, 'f', { plan: 'free' })).toMatchObject({ value: 'A', reason: 'DEFAULT' });
  });

  it('ANDs the conditions of a rule and never matches a rule without conditions', () => {
    const both = snapshot([def('f', { fallthrough: { variation: 'off' }, rules: [{ id: 'r', conditions: [cond('plan', 'in', ['pro']), cond('country', 'in', ['DE'])], serve: { variation: 'on' } }] })]);
    expect(evaluateFlag(both, 'f', { plan: 'pro', country: 'DE' }).variant).toBe('on');
    expect(evaluateFlag(both, 'f', { plan: 'pro', country: 'US' }).variant).toBe('off');
    const empty = snapshot([def('f', { fallthrough: { variation: 'off' }, rules: [{ id: 'r', conditions: [], serve: { variation: 'on' } }] })]);
    expect(evaluateFlag(empty, 'f', {}).variant).toBe('off');
  });

  it('implements every text, number, semver and date operator', () => {
    expect(matches(cond('email', 'ends_with', ['@acme.com']), { email: 'ada@acme.com' })).toBe(true);
    expect(matches(cond('email', 'starts_with', ['grace']), { email: 'ada@acme.com' })).toBe(false);
    expect(matches(cond('path', 'contains', ['/beta/']), { path: '/app/beta/x' })).toBe(true);
    expect(matches(cond('email', 'matches', ['^[a-z]+@acme\\.(com|io)$']), { email: 'ada@acme.io' })).toBe(true);
    expect(matches(cond('age', 'gte', ['18']), { age: 18 })).toBe(true);
    expect(matches(cond('age', 'gt', ['18']), { age: '18' })).toBe(false);
    expect(matches(cond('age', 'lt', ['18']), { age: '17.5' })).toBe(true);
    expect(matches(cond('age', 'lte', ['18']), { age: 'eighteen' })).toBe(false);
    expect(matches(cond('version', 'semver_gte', ['2.1.0']), { version: 'v2.1' })).toBe(true);
    expect(matches(cond('version', 'semver_lt', ['2.0.0']), { version: '2.0.0-beta.3' })).toBe(true);
    expect(matches(cond('version', 'semver_eq', ['1.4.0']), { version: '1.4' })).toBe(true);
    expect(matches(cond('version', 'semver_gt', ['1.0.0']), { version: 'latest' })).toBe(false);
    expect(matches(cond('signup', 'after', ['2024-01-01T00:00:00Z']), { signup: '2024-03-01' })).toBe(true);
    expect(matches(cond('signup', 'before', ['2024-01-01T00:00:00Z']), { signup: Date.parse('2023-06-01') })).toBe(true);
    expect(matches(cond('signup', 'before', ['1704067200000']), { signup: '2023-12-31T23:59:59Z' })).toBe(true);
    expect(matches(cond('beta', 'in', ['true']), { beta: true })).toBe(true);
  });

  it('matches arrays by any element, reads dotted paths and treats a missing attribute as no match', () => {
    expect(matches(cond('groups', 'in', ['admins']), { groups: ['staff', 'admins'] })).toBe(true);
    expect(matches(cond('org.tier', 'in', ['gold']), { org: { tier: 'gold' } })).toBe(true);
    expect(matches(cond('org.tier', 'in', ['gold']), { 'org.tier': 'gold' })).toBe(true);
    expect(matches(cond('org.tier', 'in', ['gold']), { org: ['gold'] })).toBe(false);
    expect(matches(cond('targetingKey', 'in', ['u1']), { key: 'u1' })).toBe(true);
    // Negation never turns a missing attribute into a match...
    expect(matches(cond('plan', 'in', ['free'], true), {})).toBe(false);
    expect(matches(cond('plan', 'in', ['free'], true), { plan: 'pro' })).toBe(true);
    // ...except for "is set".
    expect(matches(cond('plan', 'exists', [], true), {})).toBe(true);
    expect(matches(cond('plan', 'exists', []), { plan: null })).toBe(false);
  });

  it('bounds regular expressions: long and invalid patterns never match, long inputs are cut', () => {
    expect(matches(cond('s', 'matches', ['a'.repeat(501)]), { s: 'a'.repeat(501) })).toBe(false);
    expect(matches(cond('s', 'matches', ['(unclosed']), { s: '(unclosed' })).toBe(false);
    expect(matches(cond('s', 'matches', ['x$']), { s: `${'a'.repeat(5000)}x` })).toBe(false);
    expect(matches(cond('s', 'ends_with', ['x']), { s: `${'a'.repeat(5000)}x` })).toBe(false);
    expect(matches(cond('s', 'matches', ['^a{4096}$']), { s: 'a'.repeat(9000) })).toBe(true);
  });

  it('evaluates segments: included wins, excluded beats rules, any rule matches', () => {
    const seg: SegmentDefinition = {
      key: 'beta',
      included: ['ada', 'both'],
      excluded: ['grace', 'both'],
      rules: [{ id: 's1', conditions: [cond('email', 'ends_with', ['@acme.com'])] }, { id: 's2', conditions: [cond('plan', 'in', ['enterprise'])] }],
    };
    const c = cond('', 'in_segment', ['beta']);
    expect(matches(c, { targetingKey: 'ada' }, [seg])).toBe(true);
    expect(matches(c, { targetingKey: 'both' }, [seg])).toBe(true);
    expect(matches(c, { targetingKey: 'grace', email: 'grace@acme.com' }, [seg])).toBe(false);
    expect(matches(c, { targetingKey: 'alan', email: 'alan@acme.com' }, [seg])).toBe(true);
    expect(matches(c, { plan: 'enterprise' }, [seg])).toBe(true);
    expect(matches(c, { plan: 'free' }, [seg])).toBe(false);
    expect(matches(cond('', 'in_segment', ['beta'], true), { plan: 'free' }, [seg])).toBe(true);
    expect(matches(cond('', 'in_segment', ['missing']), { targetingKey: 'ada' }, [seg])).toBe(false);
  });

  it('stops segments that reference each other in a loop', () => {
    const a: SegmentDefinition = { key: 'a', included: [], excluded: [], rules: [{ id: 'x', conditions: [cond('', 'in_segment', ['b'])] }] };
    const b: SegmentDefinition = { key: 'b', included: [], excluded: [], rules: [{ id: 'y', conditions: [cond('', 'in_segment', ['a'])] }] };
    expect(matches(cond('', 'in_segment', ['a']), { targetingKey: 'u' }, [a, b])).toBe(false);
  });

  it('requires prerequisites to be on and serve a listed variation, and survives cycles', () => {
    const base = def('base', { rules: [{ id: 'r', conditions: [cond('plan', 'in', ['free'])], serve: { variation: 'off' } }] });
    const child = def('child', { prerequisites: [{ flagKey: 'base', variations: ['on'] }] });
    const snap = snapshot([base, child]);
    expect(evaluateFlag(snap, 'child', { plan: 'pro' })).toMatchObject({ variant: 'on', reason: 'DEFAULT' });
    expect(evaluateFlag(snap, 'child', { plan: 'free' })).toMatchObject({ variant: 'off', reason: 'PREREQUISITE_FAILED' });
    const offBase = snapshot([def('base', { enabled: false, offVariation: 'on' }), child]);
    // A disabled prerequisite fails even when its off variation is the one required.
    expect(evaluateFlag(offBase, 'child', {})).toMatchObject({ reason: 'PREREQUISITE_FAILED' });
    const missing = snapshot([child]);
    expect(evaluateFlag(missing, 'child', {})).toMatchObject({ reason: 'PREREQUISITE_FAILED' });
    const cyc = snapshot([def('x', { prerequisites: [{ flagKey: 'y', variations: ['on'] }] }), def('y', { prerequisites: [{ flagKey: 'x', variations: ['on'] }] })]);
    expect(evaluateFlag(cyc, 'x', {})).toMatchObject({ reason: 'PREREQUISITE_FAILED', variant: 'off' });
  });

  it('splits by the targeting key or another attribute and reports a missing one', () => {
    const split = (bucketBy?: string) =>
      snapshot([def('f', { fallthrough: { rollout: { ...(bucketBy ? { bucketBy } : {}), weights: [{ variation: 'on', weight: 30_000 }, { variation: 'off', weight: 70_000 }] } } })]);
    const r = evaluateFlag(split(), 'f', { targetingKey: 'u-1' });
    expect(r.reason).toBe('SPLIT');
    expect(r.bucket).toBe(flagBucket('f', 'f-salt', 'u-1'));
    expect(r.variant).toBe(r.bucket! < 30_000 ? 'on' : 'off');
    expect(evaluateFlag(split(), 'f', {})).toMatchObject({ reason: 'ERROR', errorCode: 'TARGETING_KEY_MISSING', value: undefined });
    const byOrg = split('org.id');
    const first = evaluateFlag(byOrg, 'f', { targetingKey: 'a', org: { id: 'acme' } }).variant;
    for (const user of ['b', 'c', 'd', 'e']) expect(evaluateFlag(byOrg, 'f', { targetingKey: user, org: { id: 'acme' } }).variant).toBe(first);
    // A 100% rollout needs no bucketing (and no targeting key).
    expect(evaluateFlag(snapshot([def('f', { fallthrough: { rollout: { weights: [{ variation: 'on', weight: ROLLOUT_SCALE }] } } })]), 'f', {})).toMatchObject({ variant: 'on', reason: 'DEFAULT' });
  });

  it('explains every step it took', () => {
    const snap = snapshot([def('f', { targets: [{ variation: 'on', values: ['vip'] }], rules: [{ id: 'r', name: 'Pros', conditions: [cond('plan', 'in', ['pro'])], serve: { variation: 'off' } }] })]);
    const r = evaluateFlag(snap, 'f', { targetingKey: 'u', plan: 'free' }, { explain: true });
    expect(r.trace!.map((s) => [s.kind, s.matched])).toEqual([
      ['target', false],
      ['rule', false],
      ['fallthrough', true],
    ]);
    expect(r.trace![1]!.conditions![0]).toMatchObject({ attribute: 'plan', actual: 'free', matched: false });
  });
});

describe('validation', () => {
  it('checks variations against the flag type', () => {
    expect(validateVariations('boolean', [{ key: 'on', value: true }, { key: 'off', value: false }])).toBeNull();
    expect(validateVariations('boolean', [{ key: 'on', value: true }, { key: 'yes', value: true }])).toMatch(/same value/);
    expect(validateVariations('string', [{ key: 'a', value: 1 }])).toMatch(/must be a string/);
    expect(validateVariations('number', [{ key: 'a', value: 1 }, { key: 'a', value: 2 }])).toMatch(/Duplicate/);
    expect(validateVariations('json', [{ key: 'a', value: null }])).toMatch(/null/);
    expect(validateVariations('string', [{ key: 'bad key', value: 'x' }])).toMatch(/Invalid variation key/);
  });

  it('rejects operator values that can never match', () => {
    expect(validateCondition(cond('v', 'semver_gt', ['one']))).toMatch(/semantic version/);
    expect(validateCondition(cond('n', 'gt', ['ten']))).toMatch(/number/);
    expect(validateCondition(cond('d', 'before', ['someday']))).toMatch(/date/);
    expect(validateCondition(cond('s', 'matches', ['(']))).toMatch(/regular expression/);
    expect(validateCondition(cond('s', 'in', []))).toMatch(/at least one value/);
    expect(validateCondition(cond('', 'in_segment', ['x']), new Set(['y']))).toMatch(/does not exist/);
    expect(validateCondition(cond('s', 'exists', []))).toBeNull();
  });

  it('validates a whole environment config', () => {
    const variations = [
      { key: 'on', value: true },
      { key: 'off', value: false },
    ];
    const ok: FlagDefinition = def('f');
    expect(validateEnvConfig(ok, variations)).toBeNull();
    expect(validateEnvConfig({ ...ok, offVariation: 'nope' }, variations)).toMatch(/off variation/);
    expect(validateEnvConfig({ ...ok, fallthrough: { rollout: { weights: [{ variation: 'on', weight: 50_000 }] } } }, variations)).toMatch(/add up to 50%/);
    expect(validateEnvConfig({ ...ok, fallthrough: { variation: 'on', rollout: { weights: [] } } }, variations)).toMatch(/not both/);
    expect(validateEnvConfig({ ...ok, rules: [{ id: 'a', conditions: [], serve: { variation: 'on' } }] }, variations)).toMatch(/at least one condition/);
    expect(
      validateEnvConfig(
        {
          ...ok,
          rules: [
            { id: 'a', conditions: [cond('x', 'in', ['1'])], serve: { variation: 'on' } },
            { id: 'a', conditions: [cond('x', 'in', ['2'])], serve: { variation: 'on' } },
          ],
        },
        variations,
      ),
    ).toMatch(/duplicate rule id/);
    expect(validateEnvConfig({ ...ok, targets: [{ variation: 'on', values: ['u'] }, { variation: 'off', values: ['u'] }] }, variations)).toMatch(/targeted twice/);
    expect(validateEnvConfig({ ...ok, prerequisites: [{ flagKey: 'f', variations: ['on'] }] }, variations, { selfKey: 'f' })).toMatch(/own prerequisite/);
    expect(validateEnvConfig({ ...ok, prerequisites: [{ flagKey: 'g', variations: ['on'] }] }, variations, { flagKeys: new Set(['f']) })).toMatch(/does not exist/);
  });

  it('normalizes stored configs and describes differences', () => {
    const n = normalizeEnvConfig({ enabled: 'yes', rules: [{ conditions: [{ attribute: 'a', op: 'bogus', values: [1] }] }], targets: 'x' }, 'off', 'on');
    expect(n).toEqual({
      enabled: false,
      offVariation: 'off',
      fallthrough: { variation: 'on' },
      rules: [{ id: 'rule-1', conditions: [{ attribute: 'a', op: 'in', values: ['1'] }], serve: { variation: 'on' } }],
      targets: [],
      prerequisites: [],
    });
    const before = def('f');
    const after = { ...before, enabled: false, fallthrough: rolloutServe('on', 'off', 25), rules: [{ id: 'r', conditions: [cond('a', 'in', ['1'])], serve: { variation: 'on' } }] };
    expect(diffEnvConfig(before, after)).toEqual(['Turned off', 'Default rule on → on 25% / off 75%', '1 rule added']);
    expect(diffEnvConfig(before, before)).toEqual(['No changes']);
    expect(singleServedVariation(before)).toBe('on');
    expect(singleServedVariation(after)).toBe('off');
    expect(singleServedVariation({ ...after, enabled: true })).toBeNull();
  });

  it('validates rollout steps', () => {
    expect(validateSteps([{ percent: 10, minutes: 5 }, { percent: 100, minutes: 0 }])).toEqual([
      { percent: 10, minutes: 5 },
      { percent: 100, minutes: 0 },
    ]);
    expect(() => validateSteps([])).toThrow(/1 to 10 steps/);
    expect(() => validateSteps([{ percent: 50, minutes: 1 }, { percent: 20, minutes: 1 }])).toThrow(/increase/);
    expect(() => validateSteps([{ percent: 10, minutes: 20_000 }])).toThrow(/10080/);
  });
});

describe('experiment statistics', () => {
  it('computes normal, Student t and chi-square distributions', () => {
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 5);
    expect(normalCdf(-1)).toBeCloseTo(0.158655, 5);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.001)).toBeCloseTo(-3.090232, 4);
    expect(studentTQuantile(0.975, 10)).toBeCloseTo(2.228139, 4);
    expect(studentTQuantile(0.975, 30)).toBeCloseTo(2.042272, 4);
    expect(studentTQuantile(0.995, 5)).toBeCloseTo(4.032143, 3);
    expect(chiSquareSf(3.841459, 1)).toBeCloseTo(0.05, 4);
    expect(chiSquareSf(5.991465, 2)).toBeCloseTo(0.05, 4);
    expect(chiSquareSf(16.918978, 9)).toBeCloseTo(0.05, 4);
  });

  it('runs the two-proportion z-test', () => {
    const r = twoProportionTest({ conversions: 100, units: 1000 }, { conversions: 130, units: 1000 }, 0.95)!;
    expect(r.diff).toBeCloseTo(0.03, 10);
    expect(r.pValue).toBeCloseTo(0.0355, 3);
    // Unpooled 95% interval: 0.03 ± 1.96 × 0.01425.
    expect(r.ci[0]).toBeCloseTo(0.00207, 4);
    expect(r.ci[1]).toBeCloseTo(0.05793, 4);
    expect(twoProportionTest({ conversions: 0, units: 0 }, { conversions: 1, units: 2 }, 0.95)).toBeNull();
    expect(twoProportionTest({ conversions: 0, units: 10 }, { conversions: 0, units: 10 }, 0.95)!.pValue).toBe(1);
  });

  it("runs Welch's t-test", () => {
    // Equal sizes and variances: df = 2n - 2 = 18, t = 1 / sqrt(0.2) = 2.236.
    const r = welchTest({ n: 10, mean: 0, variance: 1 }, { n: 10, mean: 1, variance: 1 }, 0.95)!;
    expect(r.diff).toBe(1);
    expect(r.pValue).toBeGreaterThan(0.035);
    expect(r.pValue).toBeLessThan(0.041);
    const q = 2.100922; // t(0.975, 18)
    expect(r.ci[0]).toBeCloseTo(1 - q * Math.sqrt(0.2), 3);
    expect(welchTest({ n: 1, mean: 0, variance: 0 }, { n: 5, mean: 1, variance: 1 }, 0.95)).toBeNull();
    expect(welchTest({ n: 5, mean: 2, variance: 0 }, { n: 5, mean: 2, variance: 0 }, 0.95)!.pValue).toBe(1);
  });

  it('flags a sample ratio mismatch', () => {
    expect(sampleRatioTest({ a: 5000, b: 5000 }, { a: 1, b: 1 })!.pValue).toBeCloseTo(1, 6);
    const bad = sampleRatioTest({ a: 5200, b: 4800 }, { a: 1, b: 1 })!;
    expect(bad.pValue).toBeLessThan(0.001);
    expect(bad.expected).toEqual({ a: 5000, b: 5000 });
    expect(sampleRatioTest({ a: 2480, b: 7520 }, { a: 0.25, b: 0.75 })!.pValue).toBeGreaterThan(0.5);
    expect(sampleRatioTest({ a: 10 }, { a: 1 })).toBeNull();
  });
});

// ---------------------------------------------------------------------------------- SDK parity

const ATTRS = ['plan', 'country', 'email', 'age', 'version', 'signup', 'groups', 'org.tier', 'beta'];
const VALUES: Record<string, string[]> = {
  plan: ['free', 'pro', 'team', 'enterprise'],
  country: ['US', 'DE', 'NG', 'BR', 'JP'],
  email: ['@acme.com', '@example.org', 'ada', 'grace', '^[a-m].*@acme\\.com$', '.org$'],
  age: ['18', '21', '30.5', '65'],
  version: ['1.0.0', '1.2', '2.0.0-beta.1', '2.0.0', 'v3'],
  signup: ['2023-01-01T00:00:00Z', '2024-06-01', '1700000000000'],
  groups: ['admins', 'staff', 'beta'],
  'org.tier': ['gold', 'silver'],
  beta: ['true', 'false'],
};

function generate(seed: number): { snap: FlagsSnapshot; contexts: Record<string, unknown>[] } {
  const rand = rng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const segments: SegmentDefinition[] = ['seg-a', 'seg-b'].map((key) => ({
    key,
    included: [`u${Math.floor(rand() * 40)}`],
    excluded: [`u${Math.floor(rand() * 40)}`],
    rules: [{ id: `${key}-r`, conditions: [randomCondition()] }],
  }));
  function randomCondition(): FlagCondition {
    const op = pick(CONDITION_OPS);
    if (op === 'in_segment') return cond('', op, [pick(['seg-a', 'seg-b', 'seg-missing'])], rand() < 0.2);
    const attribute = op.startsWith('semver') ? 'version' : op === 'before' || op === 'after' ? 'signup' : ['lt', 'lte', 'gt', 'gte'].includes(op) ? 'age' : pick(ATTRS);
    const values = Array.from({ length: 1 + Math.floor(rand() * 2) }, () => pick(VALUES[attribute]!));
    return cond(attribute, op, values, rand() < 0.15);
  }
  const variations = [
    { key: 'a', value: 'A' },
    { key: 'b', value: 'B' },
    { key: 'c', value: 'C' },
  ];
  const serve = () => {
    if (rand() < 0.5) return { variation: pick(['a', 'b', 'c']) };
    const w1 = Math.floor(rand() * ROLLOUT_SCALE);
    const w2 = Math.floor(rand() * (ROLLOUT_SCALE - w1));
    return { rollout: { ...(rand() < 0.3 ? { bucketBy: pick(['org.tier', 'country', 'missing']) } : {}), weights: [{ variation: 'a', weight: w1 }, { variation: 'b', weight: w2 }, { variation: 'c', weight: ROLLOUT_SCALE - w1 - w2 }] } };
  };
  const flags: FlagDefinition[] = [];
  for (let i = 0; i < 8; i++) {
    flags.push(
      def(`flag-${i}`, {
        type: 'string',
        salt: `salt-${seed}-${i}`,
        version: i + 1,
        variations,
        enabled: rand() < 0.85,
        offVariation: pick(['a', 'b', 'c']),
        fallthrough: serve(),
        targets: rand() < 0.4 ? [{ variation: pick(['a', 'b', 'c']), values: [`u${Math.floor(rand() * 40)}`, `u${Math.floor(rand() * 40)}`] }] : [],
        rules: Array.from({ length: Math.floor(rand() * 4) }, (_, r) => ({ id: `r${r}`, conditions: Array.from({ length: 1 + Math.floor(rand() * 3) }, randomCondition), serve: serve() })),
        prerequisites: i > 0 && rand() < 0.35 ? [{ flagKey: `flag-${Math.floor(rand() * 8)}`, variations: [pick(['a', 'b', 'c'])] }] : [],
      }),
    );
  }
  const contexts = Array.from({ length: 60 }, () => {
    const ctx: Record<string, unknown> = {};
    if (rand() < 0.8) ctx.targetingKey = `u${Math.floor(rand() * 40)}`;
    else if (rand() < 0.5) ctx.key = Math.floor(rand() * 100);
    if (rand() < 0.8) ctx.plan = pick(VALUES.plan!);
    if (rand() < 0.7) ctx.country = pick(VALUES.country!);
    if (rand() < 0.7) ctx.email = `${pick(['ada', 'grace', 'alan', 'zed'])}${pick(['@acme.com', '@example.org'])}`;
    if (rand() < 0.6) ctx.age = rand() < 0.5 ? Math.floor(rand() * 80) : String(Math.floor(rand() * 80));
    if (rand() < 0.6) ctx.version = pick(['0.9.0', '1.0.0', '1.2.1', '2.0.0-alpha', '2.0.0-beta.2', '2.0.0', '3.1', 'nightly']);
    if (rand() < 0.5) ctx.signup = rand() < 0.5 ? pick(['2022-05-01', '2024-01-15T10:00:00Z', 'not a date']) : 1690000000000 + Math.floor(rand() * 2e10);
    if (rand() < 0.4) ctx.groups = Array.from({ length: Math.floor(rand() * 3) }, () => pick(VALUES.groups!));
    if (rand() < 0.4) ctx.org = { tier: pick(VALUES['org.tier']!) };
    if (rand() < 0.3) ctx.beta = rand() < 0.5;
    return ctx;
  });
  return { snap: snapshot(flags, segments), contexts };
}

const comparable = (r: Record<string, unknown>) => JSON.parse(JSON.stringify({ value: r.value, variant: r.variant, reason: r.reason, errorCode: r.errorCode, ruleId: r.ruleId, ruleIndex: r.ruleIndex, bucket: r.bucket, version: r.version }));

describe('SDK parity', () => {
  it('the minified SDK evaluates generated flags exactly like the server', () => {
    const bundle = flagsSdk();
    expect(bundle.js.length).toBeLessThan(flagsSdkSource().length);
    const sdk = loadSdk(bundle.js);
    expect(sdk.VERSION).toBe(bundle.version);
    let compared = 0;
    const reasons = new Set<string>();
    for (let seed = 1; seed <= 25; seed++) {
      const { snap, contexts } = generate(seed);
      // The SDK sees the config the way it arrives: as parsed JSON.
      const wire = JSON.parse(JSON.stringify(snap));
      for (const ctx of contexts) {
        for (const key of Object.keys(snap.flags)) {
          const server = comparable(evaluateFlag(snap, key, ctx) as unknown as Record<string, unknown>);
          const client = comparable(sdk.evaluate(wire, key, JSON.parse(JSON.stringify(ctx))));
          if (JSON.stringify(server) !== JSON.stringify(client)) throw new Error(`mismatch for seed ${seed}, flag ${key}, context ${JSON.stringify(ctx)}: server ${JSON.stringify(server)} sdk ${JSON.stringify(client)}`);
          reasons.add(server.reason);
          compared++;
        }
      }
    }
    expect(compared).toBe(25 * 60 * 8);
    // The generator reaches every outcome, so the comparison covers every code path.
    expect([...reasons].sort()).toEqual(['DEFAULT', 'DISABLED', 'ERROR', 'PREREQUISITE_FAILED', 'SPLIT', 'TARGETING_MATCH']);
  });

  it('exposes span attributes that link telemetry to the variant served', () => {
    const sdk = loadSdk(flagsSdk().js);
    expect(sdk.spanAttributes({ flagKey: 'new-checkout', variant: 'on' })).toEqual({ 'feature_flag.new-checkout': 'on' });
    expect(sdk.spanAttributes({ flagKey: 'x' })).toEqual({});
  });
});
