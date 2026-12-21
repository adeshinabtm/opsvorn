import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { evalExpression, expressionRefs, parseExpression, renderDeep, renderTemplate, templateError } from '../src/shared/workflow-expr';
import { allSteps, coerceInputs, emptyDefinition, hasErrors, newStep, validateWorkflow, type ConnectionKind, type WorkflowDefinition } from '../src/shared/workflows';
import { openSecrets, sealSecrets } from '../src/workflows/connections';
import { runScript, ScriptError } from '../src/workflows/script';
import { signV4 } from '../src/workflows/sigv4';
import { buildTemplate, listTemplates } from '../src/workflows/templates';
import { nextCronTime, signBody, triggerRejects, verifySignature, webhookPayload } from '../src/workflows/triggers';

const scope = {
  trigger: { alert: { id: 42, severity: 'critical', summary: 'Checkout 5xx above 5%', tags: ['team:payments', 'tier:1'] }, service: { name: 'checkout' } },
  steps: { logs: { output: { count: 3, logs: [{ message: 'timeout' }, { message: 'refused' }, { message: 'timeout' }] } } },
  inputs: { replicas: '4' },
};

describe('expressions and templates', () => {
  it('evaluates comparisons, word operators, membership and filters', () => {
    expect(evalExpression("trigger.alert.severity == 'critical' and steps.logs.output.count > 2", scope)).toBe(true);
    expect(evalExpression("not (trigger.alert.severity in ['info', 'warning'])", scope)).toBe(true);
    expect(evalExpression("trigger.alert.summary | contains('5xx')", scope)).toBe(true);
    expect(evalExpression("steps.logs.output.logs | pluck('message') | unique | join(', ')", scope)).toBe('timeout, refused');
    expect(evalExpression("upper(trigger.service.name) ~ '-' ~ trigger.alert.id", scope)).toBe('CHECKOUT-42');
    expect(evalExpression('inputs.replicas | int', scope)).toBe(4);
    expect(evalExpression("trigger.missing.deep ?? 'none'", scope)).toBe('none');
    expect(evalExpression("trigger.alert.id > 40 ? 'big' : 'small'", scope)).toBe('big');
    expect(evalExpression("count(steps.logs.output.logs, 'message', 'timeout')", scope)).toBe(2);
  });

  it('keeps the type of a lone expression and renders text otherwise', () => {
    expect(renderTemplate('{{ trigger.alert.tags }}', scope)).toEqual(['team:payments', 'tier:1']);
    expect(renderTemplate('{{trigger.alert.id}}', scope)).toBe(42);
    expect(renderTemplate('Alert #{{ trigger.alert.id }} on {{ trigger.service.name }}', scope)).toBe('Alert #42 on checkout');
    expect(renderTemplate('no template', scope)).toBe('no template');
    expect(renderDeep({ a: ['{{ trigger.alert.id }}', 'x'], b: { c: '{{ trigger.alert.severity | upper }}' } }, scope)).toEqual({ a: [42, 'x'], b: { c: 'CRITICAL' } });
  });

  it('reads data only: no calls into host objects', () => {
    expect(evalExpression('trigger.constructor', { trigger: { constructor: 'x' } })).toBeUndefined();
    expect(evalExpression("trigger['__proto__']", scope)).toBeUndefined();
    expect(evalExpression('trigger.alert.summary.length', scope)).toBe(21);
    expect(evalExpression('trigger.alert.summary | length', scope)).toBe(21);
    expect(() => evalExpression('trigger.alert.summary.constructor("return 1")', scope)).toThrow();
    expect(() => evalExpression('process.exit(1)', scope)).toThrow();
  });

  it('reports syntax errors and the paths an expression reads', () => {
    expect(templateError('{{ trigger.alert.id ')).toMatch(/never closed/);
    expect(templateError('{{ 1 + }}')).toBeTruthy();
    expect(templateError('plain {{ steps.a.output }}')).toBeNull();
    expect(expressionRefs(parseExpression("steps.query.output.value > 5 and trigger.alert.severity == 'high'"))).toEqual(
      expect.arrayContaining(['steps.query.output.value', 'trigger.alert.severity']),
    );
  });
});

const conns = new Map<string, ConnectionKind>([
  ['11111111-1111-4111-8111-111111111111', 'kubernetes'],
  ['22222222-2222-4222-8222-222222222222', 'http'],
  ['33333333-3333-4333-8333-333333333333', 'github'],
  ['44444444-4444-4444-8444-444444444444', 'slack'],
  ['55555555-5555-4555-8555-555555555555', 'aws'],
]);
const env = {
  channelIds: ['66666666-6666-4666-8666-666666666666'],
  connections: Object.fromEntries([...conns].map(([id, kind]) => [kind, id])) as Partial<Record<ConnectionKind, string>>,
};

describe('validation', () => {
  it('accepts every template built against a configured instance', () => {
    const list = listTemplates();
    expect(list.length).toBeGreaterThanOrEqual(5);
    for (const t of list) {
      const built = buildTemplate(t.key, env)!;
      const issues = validateWorkflow(built.definition, { connections: conns });
      expect(issues.filter((i) => i.level === 'error'), t.key).toEqual([]);
      expect(allSteps(built.definition).length).toBeGreaterThan(0);
    }
  });

  it('finds the problems that block saving', () => {
    const def: WorkflowDefinition = {
      trigger: { type: 'schedule', cron: 'every minute' },
      steps: [
        { id: 'a', kind: 'action', action: 'util.log', inputs: { message: '{{ steps.b.output' } },
        { id: 'a', kind: 'action', action: 'no.such', inputs: {} },
        { id: 'restart', kind: 'action', action: 'k8s.restart', connectionId: '22222222-2222-4222-8222-222222222222', inputs: { name: 'checkout' } },
        { id: 'branch', kind: 'if', condition: 'trigger.x ==', then: [], else: [] },
        { id: 'js', kind: 'script', code: 'return 1' },
      ],
    };
    const issues = validateWorkflow(def, { connections: conns, allowScripts: false });
    const text = issues.filter((i) => i.level === 'error').map((i) => `${i.target}: ${i.message}`);
    expect(text.some((t) => t.startsWith('trigger:'))).toBe(true);
    expect(text.some((t) => /never closed/.test(t))).toBe(true);
    expect(text.some((t) => /used twice|unique|duplicate/i.test(t))).toBe(true);
    expect(text.some((t) => /no\.such/.test(t))).toBe(true);
    expect(text.some((t) => t.startsWith('restart:') && /kubernetes|Kubernetes/.test(t))).toBe(true);
    expect(text.some((t) => t.startsWith('branch:'))).toBe(true);
    expect(text.some((t) => t.startsWith('js:') && /admin/i.test(t))).toBe(true);
    expect(validateWorkflow(def, { connections: conns, allowScripts: true }).some((i) => i.target === 'js' && /admin/i.test(i.message))).toBe(false);
  });

  it('warns (without blocking) about an empty workflow and builds valid new steps', () => {
    const def = emptyDefinition('alert');
    expect(hasErrors(validateWorkflow(def))).toBe(false);
    for (const kind of ['if', 'switch', 'parallel', 'wait', 'approval', 'stop'] as const) def.steps.push(newStep(def, kind));
    def.steps.push(newStep(def, 'action', 'util.log'));
    expect(new Set(allSteps(def).map((s) => s.id)).size).toBe(allSteps(def).length);
    (def.steps.at(-1) as { inputs: Record<string, unknown> }).inputs.message = 'hello';
    expect(validateWorkflow(def).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('coerces manual run inputs', () => {
    const fields = [
      { key: 'replicas', label: 'Replicas', type: 'number' as const, required: true },
      { key: 'env', label: 'Environment', type: 'select' as const, options: ['prod', 'staging'], default: 'staging' },
      { key: 'force', label: 'Force', type: 'boolean' as const },
    ];
    expect(coerceInputs(fields, { replicas: '3', force: 'true' })).toEqual({ values: { replicas: 3, env: 'staging', force: true }, errors: [] });
    expect(coerceInputs(fields, { env: 'qa' }).errors).toEqual(['Replicas is required', 'Environment must be one of prod, staging']);
  });
});

describe('triggers', () => {
  it('filters events by type, severity, service and monitor tags', () => {
    const payload = { alert: { severity: 'critical', source: 'monitor' }, service: { id: 's1' }, monitor: { tags: ['tier:1'] } };
    expect(triggerRejects({ type: 'alert' }, 'alert', 'created', payload)).toBeNull();
    expect(triggerRejects({ type: 'alert' }, 'alert', 'resolved', payload)).toBe('event');
    expect(triggerRejects({ type: 'alert', severities: ['high'] }, 'alert', 'created', payload)).toBe('severity');
    expect(triggerRejects({ type: 'alert', serviceIds: ['s2'] }, 'alert', 'created', payload)).toBe('service');
    expect(triggerRejects({ type: 'alert', monitorTags: ['tier:1'], sources: ['monitor'] }, 'alert', 'created', payload)).toBeNull();
    expect(triggerRejects({ type: 'monitor', states: ['down'] }, 'monitor', 'up', payload)).toBe('state');
  });

  it('computes the next cron time in a time zone', () => {
    expect(nextCronTime('*/5 * * * *', 'UTC', new Date('2026-01-01T10:02:00Z'))?.toISOString()).toBe('2026-01-01T10:05:00.000Z');
    expect(nextCronTime('0 9 * * *', 'America/New_York', new Date('2026-01-01T12:00:00Z'))?.toISOString()).toBe('2026-01-01T14:00:00.000Z');
    expect(nextCronTime('not cron', 'UTC')).toBeNull();
  });

  it('verifies webhook signatures over the raw body', () => {
    const body = Buffer.from('{"deploy":"v42"}');
    const sig = signBody('s3cret', body);
    expect(sig).toBe(`sha256=${crypto.createHmac('sha256', 's3cret').update(body).digest('hex')}`);
    expect(verifySignature('s3cret', body, sig)).toBe(true);
    expect(verifySignature('s3cret', body, sig.toUpperCase().replace('SHA256', 'sha256'))).toBe(true);
    expect(verifySignature('other', body, sig)).toBe(false);
    expect(verifySignature('s3cret', Buffer.from('{"deploy":"v43"}'), sig)).toBe(false);
    expect(verifySignature('s3cret', body, undefined)).toBe(false);
    expect(verifySignature('s3cret', body, 'sha256=abc')).toBe(false);
  });

  it('parses webhook bodies and drops credential headers', () => {
    const p = webhookPayload(Buffer.from('a=1&b=two'), 'application/x-www-form-urlencoded', { authorization: 'Bearer x', 'x-team': 'payments', cookie: 'c' }, { env: 'prod' });
    expect(p.body).toEqual({ a: '1', b: 'two' });
    expect(p.headers).toEqual({ 'x-team': 'payments' });
    expect(p.query).toEqual({ env: 'prod' });
    expect(webhookPayload(Buffer.from('[1,2]'), 'text/plain', {}, {}).body).toEqual([1, 2]);
    expect(webhookPayload(Buffer.from(''), 'application/json', {}, {}).body).toEqual({});
    expect(() => webhookPayload(Buffer.from('{oops'), 'application/json', {}, {})).toThrow(/not valid JSON/);
  });
});

describe('AWS signature version 4', () => {
  const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
  const at = new Date('2015-08-30T12:36:00Z');

  it('matches the AWS test suite (get-vanilla)', () => {
    const h = signV4({ method: 'GET', url: 'https://example.amazonaws.com/', service: 'service', region: 'us-east-1' }, creds, at);
    expect(h.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
    expect(h['x-amz-date']).toBe('20150830T123600Z');
  });

  it('sorts query parameters (get-vanilla-query-order-key-case)', () => {
    const h = signV4({ method: 'GET', url: 'https://example.amazonaws.com/?Param2=value2&Param1=value1', service: 'service', region: 'us-east-1' }, creds, at);
    expect(h.authorization).toContain('Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
  });

  it('adds the session token of temporary credentials', () => {
    const h = signV4({ method: 'POST', url: 'https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/f/invocations', body: '{}', service: 'lambda', region: 'us-east-1' }, { ...creds, sessionToken: 'tok' }, at);
    expect(h['x-amz-security-token']).toBe('tok');
    expect(h.authorization).toContain('SignedHeaders=host;x-amz-date;x-amz-security-token');
  });
});

describe('script sandbox', () => {
  it('returns JSON output and console logs', () => {
    const out = runScript("console.log('rows', inputs.rows.length); return { total: inputs.rows.reduce((a, b) => a + b, 0) };", { inputs: { rows: [1, 2, 3] } }, 1000);
    expect(out.output).toEqual({ total: 6 });
    expect(out.logs).toEqual([{ level: 'info', message: 'rows 3' }]);
  });

  it('stops endless loops and has no way out of the sandbox', () => {
    expect(() => runScript('while (true) {}', {}, 50)).toThrow(/longer than 50 ms/);
    expect(() => runScript('return require("fs")', {}, 1000)).toThrow(ScriptError);
    expect(() => runScript('return process.env', {}, 1000)).toThrow(ScriptError);
    expect(() => runScript("return this.constructor.constructor('return process')()", {}, 1000)).toThrow(ScriptError);
    expect(() => runScript('return (async () => 1)()', {}, 1000)).toThrow(/synchronous/);
    expect(() => runScript('return {', {}, 1000)).toThrow(/Syntax error/);
  });

  it('refuses import(), whose rejection would hand out the host Function', () => {
    const escape = "import('node:fs').catch((e) => e.constructor.constructor('globalThis.__wfEscaped = true')()); return 1;";
    for (const code of [escape, 'return import /* x */ ("child_process");', "return 'import';", '// import\nreturn 1;']) {
      expect(() => runScript(code, {}, 1000)).toThrow(/"import" is not available in scripts/);
    }
    expect((globalThis as Record<string, unknown>).__wfEscaped).toBeUndefined();
    expect(runScript("return ['imported', 'reimport', 'import_id'].length;", {}, 1000).output).toBe(3);
  });
});

describe('connection secrets', () => {
  it('seals secrets with the instance secret', () => {
    const sealed = sealSecrets('instance-secret', { token: 'ghp_123', empty: '' })!;
    expect(sealed.startsWith('enc:v1:')).toBe(true);
    expect(sealed).not.toContain('ghp_123');
    expect(openSecrets('instance-secret', sealed)).toEqual({ token: 'ghp_123' });
    expect(() => openSecrets('other-secret', sealed)).toThrow(/decrypted/);
    expect(sealSecrets('instance-secret', {})).toBeNull();
    expect(openSecrets('instance-secret', null)).toEqual({});
  });
});
