import { describe, expect, it } from 'vitest';
import { applyPatch, baseline } from '../src/security/posture/baselines';
import { conditionProblem, evaluate } from '../src/security/posture/conditions';
import { CONTROLS, compareControls } from '../src/security/posture/frameworks';
import { analyzeTrust, decide, deniesInsecureTransport, escalationPaths, isAdmin, isPublicPolicy, parsePolicy } from '../src/security/posture/iam';
import { BUILTIN_RULES, buildCatalog, evaluateRule } from '../src/security/posture/rules';
import type { Patch, RuleInput } from '../src/security/posture/types';
import { FRAMEWORK_IDS, RESOURCE_TYPES, type FrameworkId } from '../src/shared/posture';

const NOW = Date.parse('2026-06-01T00:00:00Z');
const env = { now: NOW };
const resolve = (p: Patch | undefined): Record<string, unknown> => (typeof p === 'function' ? p(NOW) : (p ?? {}));
const input = (type: string, config: Record<string, unknown>): RuleInput => ({ type, name: 'res-1', region: 'us-east-1', tags: {}, config });

describe('built-in rule catalog', () => {
  it('has well over 120 uniquely named rules on known resource types', () => {
    expect(BUILTIN_RULES.length).toBeGreaterThanOrEqual(120);
    const ids = BUILTIN_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of BUILTIN_RULES) {
      expect(RESOURCE_TYPES[r.resourceType], r.id).toBeDefined();
      expect(RESOURCE_TYPES[r.resourceType]!.provider, r.id).toBe(r.provider);
      expect(r.id.startsWith(`${r.provider === 'kubernetes' ? 'k8s' : r.provider === 'azure' ? 'az' : r.provider}-`), r.id).toBe(true);
      expect(r.description && r.rationale && r.remediation.console, r.id).toBeTruthy();
      expect(!!r.condition !== !!r.evaluate, `${r.id} needs exactly one of condition/evaluate`).toBe(true);
      if (r.condition) expect(conditionProblem(r.condition), r.id).toBeNull();
    }
    const providers = new Set(BUILTIN_RULES.map((r) => r.provider));
    expect([...providers].sort()).toEqual(['aws', 'azure', 'gcp', 'kubernetes']);
  });

  it('maps every rule to compliance controls that exist', () => {
    const used = new Set<FrameworkId>();
    for (const r of BUILTIN_RULES) {
      expect(Object.keys(r.frameworks).length, r.id).toBeGreaterThan(0);
      for (const [fw, controls] of Object.entries(r.frameworks) as Array<[FrameworkId, string[]]>) {
        expect(FRAMEWORK_IDS, r.id).toContain(fw);
        used.add(fw);
        for (const c of controls) expect(CONTROLS[fw][c], `${r.id} → ${fw} ${c}`).toBeDefined();
      }
    }
    expect([...used].sort()).toEqual([...FRAMEWORK_IDS].sort());
  });

  it.each(BUILTIN_RULES.map((r) => [r.id, r] as const))('%s passes on its baseline and fails on its fail patch', (_id, rule) => {
    const errors: unknown[] = [];
    const base = applyPatch(baseline(rule.resourceType, NOW), resolve(rule.passPatch));
    const ok = evaluateRule(rule, input(rule.resourceType, base), env, (e) => errors.push(e));
    if (rule.passPatch) expect(ok, 'passPatch should bring the baseline into scope').not.toBeNull();
    expect(ok?.pass ?? true).toBe(true);

    const broken = applyPatch(base, resolve(rule.failPatch));
    const bad = evaluateRule(rule, input(rule.resourceType, broken), env, (e) => errors.push(e));
    expect(errors).toEqual([]);
    expect(bad).not.toBeNull();
    expect(bad!.pass).toBe(false);
    expect(bad!.message).toBeTruthy();
    expect(bad!.evidence.length).toBeGreaterThan(0);
  });

  it('applies severity and enablement overrides and adds custom rules', () => {
    const cat = buildCatalog(
      [
        { ruleId: 'aws-root-mfa', enabled: true, severity: 'medium' },
        { ruleId: 'aws-s3-versioning', enabled: false, severity: null },
      ],
      [
        {
          id: 'c1',
          ruleId: 'custom-owner-tag',
          title: 'Buckets carry an owner tag',
          description: '',
          provider: 'aws',
          resourceType: 'aws.s3.bucket',
          severity: 'low',
          scope: null,
          condition: { path: 'tags.owner', op: 'exists' },
          remediation: {},
          frameworks: {},
          enabled: true,
          createdAt: null,
          updatedAt: null,
        },
      ],
    );
    expect(cat.byId.get('aws-root-mfa')!.severity).toBe('medium');
    expect(cat.defaults.get('aws-root-mfa')).toBe('critical');
    expect(cat.byType.get('aws.s3.bucket')!.some((r) => r.id === 'aws-s3-versioning')).toBe(false);
    const custom = cat.byId.get('custom-owner-tag')!;
    expect(custom.custom).toBe(true);
    const bucket = baseline('aws.s3.bucket', NOW);
    expect(evaluateRule(custom, { ...input('aws.s3.bucket', bucket), tags: { owner: 'data' } }, env)!.pass).toBe(true);
    const res = evaluateRule(custom, input('aws.s3.bucket', bucket), env)!;
    expect(res.pass).toBe(false);
    expect(res.message).toBe('res-1 does not satisfy "Buckets carry an owner tag"');
  });

  it('never lets a crashing rule abort evaluation', () => {
    const errors: unknown[] = [];
    const res = evaluateRule(
      { ...BUILTIN_RULES[0]!, condition: undefined, evaluate: () => { throw new Error('boom'); } },
      input(BUILTIN_RULES[0]!.resourceType, {}),
      env,
      (e) => errors.push(e),
    );
    expect(res).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it('sorts control ids naturally', () => {
    expect(['1.10', '1.2', '1.1', 'A.8.10', 'A.8.2'].sort(compareControls)).toEqual(['1.1', '1.2', '1.10', 'A.8.2', 'A.8.10']);
  });
});

describe('condition language', () => {
  const doc = {
    enabled: true,
    port: '22',
    tags: { env: 'prod' },
    rules: [
      { cidr: '10.0.0.0/8', port: 22 },
      { cidr: '0.0.0.0/0', port: 443 },
    ],
    created: new Date(NOW - 100 * 86_400_000).toISOString(),
    empty: [],
  };

  it('evaluates leaves with loose equality, wildcards and dates', () => {
    expect(evaluate({ path: 'port', op: 'eq', value: 22 }, doc, env).ok).toBe(true);
    expect(evaluate({ path: 'rules[*].cidr', op: 'eq', value: '0.0.0.0/0' }, doc, env).ok).toBe(true);
    expect(evaluate({ path: 'rules[0].port', op: 'in', value: [22, 3389] }, doc, env).ok).toBe(true);
    expect(evaluate({ path: 'created', op: 'older_than_days', value: 90 }, doc, env).ok).toBe(true);
    expect(evaluate({ path: 'created', op: 'newer_than_days', value: 90 }, doc, env).ok).toBe(false);
    expect(evaluate({ path: 'missing', op: 'not_exists' }, doc, env).ok).toBe(true);
    expect(evaluate({ path: 'empty', op: 'empty' }, doc, env).ok).toBe(true);
    expect(evaluate({ path: 'tags.env', op: 'matches', value: '^pr' }, doc, env).ok).toBe(true);
  });

  it('combines conditions and reports evidence for failures', () => {
    const cond = { path: 'rules', every: { none: [{ all: [{ path: 'cidr', op: 'eq' as const, value: '0.0.0.0/0' }, { path: 'port', op: 'eq' as const, value: 443 }] }] } };
    const res = evaluate(cond, doc, env);
    expect(res.ok).toBe(false);
    expect(res.evidence[0]!.path).toBe('rules[1].cidr');
    expect(evaluate({ path: 'empty', every: { path: 'x', op: 'eq', value: 1 } }, doc, env).ok).toBe(true);
    expect(evaluate({ path: 'rules', some: { path: 'port', op: 'gt', value: 400 } }, doc, env).ok).toBe(true);
    expect(evaluate({ any: [{ path: 'enabled', op: 'eq', value: false }, { path: 'tags.env', op: 'eq', value: 'prod' }] }, doc, env).ok).toBe(true);
  });

  it('rejects unsafe or malformed conditions', () => {
    expect(conditionProblem({ path: 'a', op: 'matches', value: '(' })).toMatch(/regular expression/);
    expect(conditionProblem({ path: 'a', op: 'in', value: 'x' })).toMatch(/array/);
    expect(conditionProblem({ path: 'a', op: 'gt', value: 'x' })).toMatch(/number/);
    let deep: Parameters<typeof conditionProblem>[0] = { path: 'a', op: 'exists' };
    for (let i = 0; i < 12; i++) deep = { all: [deep] };
    expect(conditionProblem(deep)).toMatch(/nest/);
  });
});

describe('IAM policy evaluation', () => {
  const admin = parsePolicy({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] });
  const readOnly = parsePolicy({ Statement: [{ Effect: 'Allow', Action: ['s3:Get*', 's3:List*'], Resource: '*' }] });

  it('resolves allows, explicit denies and NotAction', () => {
    expect(isAdmin([admin])).toBe(true);
    expect(isAdmin([readOnly])).toBe(false);
    expect(decide([readOnly], 's3:GetObject', 'arn:aws:s3:::b/k')).toBe('allow');
    expect(decide([readOnly], 's3:PutObject', 'arn:aws:s3:::b/k')).toBe('implicit-deny');
    const denyIam = parsePolicy({ Statement: [{ Effect: 'Deny', Action: 'iam:*', Resource: '*' }] });
    expect(decide([admin, denyIam], 'iam:CreateUser')).toBe('deny');
    expect(isAdmin([admin, denyIam])).toBe(true);
    const notAction = parsePolicy({ Statement: [{ Effect: 'Allow', NotAction: 'iam:*', Resource: '*' }] });
    expect(decide([notAction], 'ec2:RunInstances')).toBe('allow');
    expect(decide([notAction], 'iam:PassRole')).toBe('implicit-deny');
    const conditional = parsePolicy({ Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: '*', Condition: { Bool: { 'aws:MultiFactorAuthPresent': 'true' } } }] });
    expect(decide([conditional], 's3:GetObject')).toBe('conditional-allow');
  });

  it('finds privilege escalation paths', () => {
    const passRole = parsePolicy({ Statement: [{ Effect: 'Allow', Action: ['iam:PassRole', 'ec2:RunInstances', 'iam:CreatePolicyVersion'], Resource: '*' }] });
    expect(escalationPaths([passRole]).map((p) => p.id)).toEqual(['create-policy-version', 'passrole-ec2']);
    expect(escalationPaths([admin])).toEqual([]);
    expect(escalationPaths([readOnly])).toEqual([]);
  });

  it('analyzes trust and resource policies', () => {
    const trust = parsePolicy({
      Statement: [
        { Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' },
        { Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::999988887777:root' }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'sts:ExternalId': 'x' } } },
      ],
    });
    const t = analyzeTrust(trust, '111122223333');
    expect(t.public).toBe(false);
    expect(t.services).toEqual(['ec2.amazonaws.com']);
    expect(t.crossAccount).toEqual([{ account: '999988887777', principal: 'arn:aws:iam::999988887777:root', externalId: true, mfa: false }]);
    expect(analyzeTrust(parsePolicy({ Statement: [{ Effect: 'Allow', Principal: '*', Action: 'sts:AssumeRole' }] }), null).public).toBe(true);

    const bucket = parsePolicy({ Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::b/*' }] });
    expect(isPublicPolicy(bucket)).toBe(true);
    const scoped = parsePolicy({
      Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::b/*', Condition: { StringEquals: { 'aws:PrincipalOrgID': 'o-1' } } }],
    });
    expect(isPublicPolicy(scoped)).toBe(false);
    const tls = parsePolicy({ Statement: [{ Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: '*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }] });
    expect(deniesInsecureTransport(tls)).toBe(true);
    expect(deniesInsecureTransport(bucket)).toBe(false);
  });

  it('parses URL-encoded policy documents', () => {
    const encoded = encodeURIComponent(JSON.stringify({ Statement: { Effect: 'Allow', Action: '*', Resource: '*' } }));
    expect(isAdmin([parsePolicy(encoded)])).toBe(true);
  });
});
