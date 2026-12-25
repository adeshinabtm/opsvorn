// Pure helpers of the AI assistant: redaction, JSON extraction, citations, eval scoring and the
// built-in model's planning.
import { describe, expect, it } from 'vitest';
import { cleanCitations, historyMessages, suggestionsFor } from '../src/assistant/agent';
import { demoComplete, type DemoHints } from '../src/assistant/demo-model';
import { scoreCase } from '../src/assistant/evals';
import { extractJson } from '../src/assistant/providers';
import { redactDeep, redactText } from '../src/assistant/redact';
import { jaccard, tokens } from '../src/assistant/similar';
import { rankHypotheses } from '../src/assistant/investigate';
import { alertFingerprint } from '../src/assistant/summaries';
import { servicesInText } from '../src/assistant/targets';
import { clipSentences, noteLine, parseRange } from '../src/assistant/tool-kit';
import { ALL_TOOLS, capJson, toolSpecs, toolsFor } from '../src/assistant/tools';
import { confidenceOf, formatTokens, splitCitations, type AiCitation } from '../src/shared/assistant';

describe('redaction', () => {
  it('masks credentials in key=value, JSON and header form', () => {
    expect(redactText('login failed password=hunter22 user=ada')).toBe('login failed password=[redacted] user=ada');
    expect(redactText('{"api_key": "abc123def456", "region": "eu"}')).toBe('{"api_key": "[redacted]", "region": "eu"}');
    expect(redactText('Authorization: Bearer eyAbCdEf0123456789')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('authorization=Basic dXNlcjpwYXNzd29yZA==')).toBe('authorization=Basic [redacted]');
    expect(redactText('GET /x?token=s3cr3tvalue&page=2')).toBe('GET /x?token=[redacted]&page=2');
  });

  it('masks well-known token formats', () => {
    const text = [
      'openai sk-proj-AbCdEfGhIjKlMnOpQrStUv',
      'stripe sk_live_51HxAbCdEfGhIjKl',
      'opsvorn vgl_abcdefghijklmnop',
      'aws AKIAABCDEFGHIJKLMNOP',
      'github ghp_abcdefghijklmnopqrstuvwxyz0123',
      'slack xoxb-1234567890-abcdef',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlXzEyMw',
    ].join('\n');
    const out = redactText(text);
    for (const leaked of ['AbCdEfGhIjKl', 'sk_live_51', 'vgl_abc', 'AKIAABCD', 'ghp_abc', 'xoxb-123', 'eyJhbGci']) expect(out).not.toContain(leaked);
    expect(out).toContain('[jwt]');
    expect(out.match(/\[secret\]/g)).toHaveLength(6);
  });

  it('masks personal data but keeps look-alikes that are not', () => {
    expect(redactText('charge for ada@example.com failed')).toBe('charge for [email] failed');
    expect(redactText('card 4242 4242 4242 4242 declined')).toBe('card [card] declined');
    expect(redactText('order 1234567890123456 shipped')).toBe('order 1234567890123456 shipped');
    expect(redactText('client 10.1.2.3 and ::ffff')).toBe('client [ip] and ::ffff');
    expect(redactText('peer fe80:0:0:0:200:f8ff:fe21:67cf')).toBe('peer [ip]');
    expect(redactText('checkout p95 is 1520 ms on v2.3.1')).toBe('checkout p95 is 1520 ms on v2.3.1');
  });

  it('redacts every string of a JSON value and keeps keys and other types', () => {
    const value = { password: 'x', note: 'mail bob@example.com', n: 3, ok: true, list: ['token=abcdef', null], nested: { 'ada@example.com': 'k' } };
    expect(redactDeep(value)).toEqual({ password: 'x', note: 'mail [email]', n: 3, ok: true, list: ['token=[redacted]', null], nested: { 'ada@example.com': 'k' } });
  });
});

describe('model output helpers', () => {
  it('extracts the JSON object of an answer', () => {
    expect(extractJson('{"query":"service:checkout"}')).toEqual({ query: 'service:checkout' });
    expect(extractJson('Sure! Here it is:\n```json\n{"a": 1, "b": {"c": [2]}}\n```\nAnything else?')).toEqual({ a: 1, b: { c: [2] } });
    expect(extractJson('The answer is {"x": true} as requested')).toEqual({ x: true });
    expect(extractJson('no json here')).toBeNull();
    expect(extractJson('{"broken": ')).toBeNull();
  });

  it('normalizes citation markers and drops unknown ones', () => {
    const cites = [1, 2, 3].map((ref): AiCitation => ({ ref, kind: 'logs', title: `t${ref}`, url: `/logs?${ref}`, tool: 'search_logs' }));
    expect(cleanCitations('Errors rose [1, 2] after the deploy [7].', cites)).toBe('Errors rose [1][2] after the deploy.');
    expect(cleanCitations('Seen in logs 【3†source】', cites)).toBe('Seen in logs [3]');
    expect(splitCitations('a [1] b [12]')).toEqual([{ text: 'a ' }, { ref: 1 }, { text: ' b ' }, { ref: 12 }]);
    expect(splitCitations('plain')).toEqual([{ text: 'plain' }]);
  });

  it('formats confidence and token counts', () => {
    expect([confidenceOf(0.9), confidenceOf(0.5), confidenceOf(0.1)]).toEqual(['high', 'medium', 'low']);
    expect([formatTokens(950), formatTokens(1500), formatTokens(25_000), formatTokens(2_500_000), formatTokens(25_000_000)]).toEqual(['950', '1.5k', '25k', '2.5M', '25M']);
  });

  it('keeps history to user and assistant text, clipped', () => {
    const long = 'x'.repeat(5000);
    const out = historyMessages([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '' },
      { role: 'tool', content: 'ignored' },
      { role: 'assistant', content: long },
    ]);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(out[1]!.content).toHaveLength(4001);
  });

  it('caps large tool results by halving their biggest arrays', () => {
    const big = { rows: Array.from({ length: 2000 }, (_, i) => ({ i, text: `row ${i} `.repeat(4) })) };
    const capped = capJson(big, 5000) as { rows: unknown[] };
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(5000);
    expect(capped.rows.length).toBeGreaterThan(10);
    expect(capJson({ small: true })).toEqual({ small: true });
  });
});

describe('eval scoring', () => {
  const c = { id: 'x', question: 'q', expectTools: ['get_service', ['search_logs', 'find_traces']], expectText: ['checkout'], expectAction: 'create_monitor' };

  it('passes when every expectation holds', () => {
    expect(scoreCase(c, ['get_service', 'find_traces', 'create_monitor'], ['create_monitor'], 'Checkout is failing')).toEqual({ passed: true, score: 1, missing: [], missingText: [] });
  });

  it('scores partial answers and names what is missing', () => {
    const r = scoreCase(c, ['get_service'], [], 'nothing found');
    expect(r.passed).toBe(false);
    expect(r.missing).toEqual(['search_logs or find_traces', 'action create_monitor']);
    expect(r.missingText).toEqual(['checkout']);
    expect(r.score).toBeCloseTo(2 / 5);
    expect(scoreCase({ id: 'y', question: 'q', expectTools: ['get_overview'] }, ['get_overview'], [], '  ').passed).toBe(false);
  });
});

describe('text matching', () => {
  it('parses relative ranges', () => {
    expect(parseRange('15m')).toBe(15 * 60_000);
    expect(parseRange(' 2w ')).toBe(14 * 86_400_000);
    expect(parseRange('1.5h')).toBe(5_400_000);
    expect(parseRange('soon')).toBeNull();
    expect(parseRange('0h')).toBeNull();
  });

  it('finds known services in text, preferring the longest name', () => {
    expect(servicesInText('Why is checkout-api slow?', ['checkout', 'checkout-api', 'db'])).toEqual(['checkout-api']);
    expect(servicesInText('checkout calls payments', ['payments', 'checkout']).sort()).toEqual(['checkout', 'payments']);
    expect(servicesInText('the checkouts page', ['checkout'])).toEqual([]);
  });

  it('compares incident texts and fingerprints alert summaries', () => {
    const a = tokens('Card payments failing: api.stripe.com timeouts');
    const b = tokens('Payments failing with Stripe API timeouts');
    expect(a.has('payment')).toBe(true);
    expect(jaccard(a, b)).toBeGreaterThan(0.2);
    expect(jaccard(a, new Set())).toBe(0);
    expect(alertFingerprint('High latency on web-12 (1520 ms)')).toBe(alertFingerprint('High latency on web-7 (980 ms)'));
    expect(alertFingerprint('Disk "/var" full on 0a1b2c3d4e')).toBe('disk "…" full on #');
  });

  it('keeps Markdown links whole when clipping a timeline note to one line', () => {
    const body = '**AI investigation** by Opsvorn · [details](https://opsvorn.example/assistant/investigations/abc)\n\nMost likely: Dependency stripe is failing (5.8% of calls) (medium confidence). Also consider: same pattern as INC-1.';
    expect(noteLine(body, 200)).toBe(
      'AI investigation by Opsvorn · [details](https://opsvorn.example/assistant/investigations/abc) — Most likely: Dependency stripe is failing (5.8% of calls) (medium confidence). Also consider: same pattern as INC-1.',
    );
    expect(noteLine(body, 74)).toBe('AI investigation by Opsvorn · [details](https://opsvorn.example/assistant/investigations/abc) — Most likely: Dependency stripe…');
    expect(noteLine('Rolled back [the deploy](/events?kind=deployment) after the error rate doubled', 12)).toBe('Rolled back…');
  });

  it('clips explanations at a sentence boundary when one fits', () => {
    const text = 'checkout calls payments, and 10% of those calls have failed. payments in turn calls stripe. Check payments\' status.';
    expect(clipSentences(text, 200)).toBe(text);
    expect(clipSentences(text, 95)).toBe('checkout calls payments, and 10% of those calls have failed. payments in turn calls stripe.');
    expect(clipSentences(text, 40)).toBe('checkout calls payments, and 10% of…');
  });
});

describe('investigation ranking', () => {
  type Target = Parameters<typeof rankHypotheses>[0];
  type Findings = Parameters<typeof rankHypotheses>[1]['findings'];
  const start = Date.UTC(2026, 11, 13, 9, 40);
  const target: Target = { type: 'incident', ref: 'INC-3', title: 'Card payments failing', url: '/incidents/INC-3', start, end: null, services: ['payments'], text: 'Card payments failing', tags: [], monitors: [] };
  const findings = (over: Partial<Findings>): Findings => ({
    window: { from: start - 3_600_000, to: start + 3_600_000 },
    services: ['payments'],
    changes: [],
    errors: [],
    traces: [],
    dependencies: [],
    dimensions: [],
    anomalies: [],
    monitors: [],
    similar: [],
    ...over,
  });
  const rank = (f: Findings, errorText = '') => rankHypotheses(target, { findings: f, refOf: () => undefined, errorText }, 'UTC');

  it('never blames error types or status codes, which failing requests have by definition', () => {
    const dims = [
      { service: 'payments', label: 'Error type', value: 'Error', selectionPct: 100, baselinePct: 6.7, url: '/traces?a' },
      { service: 'payments', label: 'rpc.grpc.status_code', value: '4', selectionPct: 100, baselinePct: 7, url: '/traces?b' },
      { service: 'payments', label: 'HTTP status', value: '502', selectionPct: 65, baselinePct: 3, url: '/traces?c' },
    ];
    expect(rank(findings({ dimensions: dims }))).toEqual([]);
    const hyps = rank(findings({ dimensions: [...dims, { service: 'payments', label: 'Region', value: 'us-east-1', selectionPct: 90, baselinePct: 30, url: '/traces?d' }] }));
    expect(hyps.map((h) => h.title)).toEqual(['Failures concentrate on region us-east-1']);
  });

  it('ranks a failing dependency that also caused a similar past incident first', () => {
    const resolution = 'Stripe API degradation in us-east-1 (Stripe incident #8841): charges timed out after 10 s, so checkout requests piled up. Mitigated by failing over to Adyen.';
    const hyps = rank(
      findings({
        dependencies: [{ name: 'stripe', direction: 'downstream', errorRate: 5.8, calls: 585, url: '/apm/map' }],
        similar: [{ ref: 'INC-1', title: 'Card payments declined during a Stripe API degradation', url: '/incidents/INC-1', similarity: 0.46, resolution, when: start - 86_400_000 * 23 }],
      }),
      'stripe charge failed: post "https://api.stripe.com/v1/charges": context deadline exceeded',
    );
    expect(hyps.map((h) => [h.category, h.confidence])).toEqual([
      ['dependency', 'high'],
      ['similar', 'medium'],
    ]);
    expect(hyps[0]!.explanation).toContain('INC-1 had the same cause.');
    expect(hyps[0]!.evidence.map((e) => e.label)).toContain('INC-1: Stripe API degradation in us-east-1 (Stripe incident #8841)');
    expect(hyps[1]!.title).toBe('Same pattern as INC-1: Stripe API degradation in us-east-1 (Stripe incident #8841)');
    expect(hyps[1]!.explanation).toContain('Mitigated by failing over to Adyen. Check whether the same fix applies.');
  });

  it('names the caller of a failing dependency and demotes one that only passes a deeper failure on', () => {
    const resolution = 'Stripe API degradation: charges timed out and the payments client retried each one for up to 30 s.';
    const all = rankHypotheses(
      { ...target, services: ['payments', 'checkout'] },
      {
        findings: findings({
          services: ['payments', 'checkout'],
          dependencies: [
            { name: 'stripe', direction: 'downstream', errorRate: 7.1, calls: 673, url: '/apm/map', via: ['payments'] },
            { name: 'payments', direction: 'downstream', errorRate: 5.6, calls: 860, url: '/apm/map', via: ['checkout'] },
          ],
          similar: [{ ref: 'INC-1', title: 'Card payments declined', url: '/incidents/INC-1', similarity: 0.46, resolution, when: start - 86_400_000 * 23 }],
        }),
        refOf: () => undefined,
        errorText: 'stripe charge failed: context deadline exceeded\npayment failed for x: payment authorization failed',
      },
      'UTC',
    );
    const hyps = all.filter((h) => h.category === 'dependency');
    expect(hyps.map((h) => h.title)).toEqual(['Dependency stripe is failing (7.1% of calls)', 'Dependency payments is failing (5.6% of calls)']);
    // INC-1 mentions the payments client, but its cause was stripe.
    expect(hyps[0]!.explanation).toContain('INC-1 had the same cause.');
    expect(hyps[1]!.explanation).not.toContain('INC-1');
    expect(hyps[0]!.explanation).toMatch(/^payments calls stripe, and 7\.1% of those calls have failed since the incident started\./);
    expect(hyps[1]!.explanation).toMatch(/^checkout calls payments, and 5\.6% of those calls have failed/);
    expect(hyps[1]!.explanation).toContain('payments in turn calls stripe, which fails 7.1% of calls, so it may only be passing that failure on.');
    expect(hyps[1]!.explanation).toContain("Check payments' status");
    expect(hyps[1]!.score).toBeLessThan(hyps[0]!.score - 0.1);
  });

  it('credits a dependency that Insights blame and folds the anomaly and its errors into it', () => {
    const insight = { title: 'Latency increase on checkout', severity: 'high', service: 'checkout', cause: 'Likely caused by error rate increase on payments', url: '/insights/1' };
    const error = { pattern: 'Payment failed for <*>: payment authorization failed: DEADLINE_EXCEEDED', count: 55, service: 'checkout', firstSeen: start - 600_000, url: '/logs?q=checkout' };
    const alone = rank(findings({ anomalies: [insight] }));
    expect(alone.map((h) => [h.title, h.explanation])).toEqual([
      ['Latency increase on checkout (likely cause: error rate increase on payments)', 'Insights detected "Latency increase on checkout" and named the likely cause: error rate increase on payments.'],
    ]);
    const hyps = rank(
      findings({ dependencies: [{ name: 'payments', direction: 'downstream', errorRate: 8.8, calls: 860, url: '/apm/map', via: ['checkout'] }], anomalies: [insight], errors: [error] }),
      'payment failed for x: payment authorization failed: deadline_exceeded',
    );
    expect(hyps.map((h) => [h.category, h.confidence])).toEqual([['dependency', 'high']]);
    expect(hyps[0]!.explanation).toContain('Insights flagged "Latency increase on checkout" and named the likely cause: error rate increase on payments.');
    expect(hyps[0]!.evidence.map((e) => e.url)).toEqual(['/apm/map', '/logs?q=checkout', '/insights/1']);
  });
});

describe('built-in model', () => {
  const all = toolSpecs(ALL_TOOLS);
  const hints = { services: ['checkout', 'payments', 'search'], now: Date.UTC(2026, 11, 14, 12) };
  const ask = (question: string, tools = all, extra: DemoHints = {}) =>
    demoComplete([{ role: 'system', content: 'sys' }, { role: 'user', content: question }], tools, { ...hints, ...extra }, false);

  it('answers greetings without tools and JSON requests with an empty object', () => {
    const hi = ask('hello');
    expect(hi.toolCalls).toEqual([]);
    expect(hi.text).toContain('Why is checkout failing?');
    expect(demoComplete([{ role: 'user', content: 'x' }], [], {}, true).text).toBe('{}');
  });

  it('gathers the usual suspects for "why" questions', () => {
    const names = ask('Why is checkout failing?').toolCalls.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['get_service', 'get_change_events', 'search_logs']));
    expect(ask('Why is checkout failing?').toolCalls.find((c) => c.name === 'get_service')!.args).toMatchObject({ name: 'checkout' });
  });

  it('ranks services for "which services" questions', () => {
    expect(ask('Which services have the most errors in the last hour, and who is on call for them?').toolCalls.map((c) => [c.name, c.args])).toEqual([
      ['list_services', { sort: 'errors', range: '1h' }],
      ['get_oncall', {}],
    ]);
    expect(ask('What are the slowest services today?').toolCalls[0]).toMatchObject({ name: 'list_services', args: { sort: 'latency', range: '24h' } });
    expect(ask('Which service has the highest error rate?').toolCalls[0]).toMatchObject({ name: 'list_services', args: { sort: 'error_rate' } });
    expect(ask('Why is checkout failing?').toolCalls.map((c) => c.name)).not.toContain('list_services');
  });

  it('uses the page context for "this"', () => {
    const r = ask('what is going on with this?', all, { context: { alertId: 42 } });
    expect(r.toolCalls[0]).toMatchObject({ name: 'get_alert', args: { id: 42 } });
    expect(ask('acknowledge it', all, { context: { alertId: 7 } }).toolCalls).toMatchObject([{ name: 'ack_alert', args: { id: 7 } }]);
  });

  it('proposes monitors from plain language', () => {
    expect(ask('Create a monitor for checkout error rate above 5%').toolCalls).toMatchObject([
      { name: 'create_monitor', args: { type: 'apm', service: 'checkout', signal: 'error_rate', threshold: 5 } },
    ]);
    expect(ask('Alert me when the TLS certificate of shop.example.com expires in less than 14 days').toolCalls).toMatchObject([
      { name: 'create_monitor', args: { type: 'tls', host: 'shop.example.com', minDaysRemaining: 14 } },
    ]);
    expect(ask('Watch https://shop.example.com/health and page me if it contains "maintenance"').toolCalls[0]!.args).toMatchObject({ type: 'http', url: 'https://shop.example.com/health', keyword: 'maintenance' });
    expect(ask('create a monitor').text).toContain('What should the monitor watch?');
  });

  it('explains a change the caller may not make instead of calling a tool it lacks', () => {
    const viewerTools = toolSpecs(toolsFor({ role: 'viewer' }));
    const r = ask('Create a monitor for checkout error rate above 5%', viewerTools, { role: 'viewer' });
    expect(r.toolCalls).toEqual([]);
    expect(r.text).toContain('needs the responder role');
    expect(ask('acknowledge alert #3', viewerTools, { role: 'viewer' }).text).toContain('needs the responder role');
  });

  it('writes the answer from tool results with their citations', () => {
    const r = demoComplete(
      [
        { role: 'user', content: 'Who is on call?' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get_oncall', args: {} }] },
        { role: 'tool', toolCallId: 'c1', content: JSON.stringify({ summary: 'Ada is on call for payments [1]', facts: ['Payments: Ada until 18:00 [1]'], sources: [{ ref: 1, title: 'On-call' }] }) },
      ],
      all,
      hints,
      false,
    );
    expect(r.toolCalls).toEqual([]);
    expect(r.text).toContain('Ada is on call for payments [1].');
    expect(r.text).toContain('- Payments: Ada until 18:00 [1]');
  });

  it('leads with next steps when asked what to do, starting with the alert still paging', () => {
    const turn = (calls: Array<[string, Record<string, unknown>, Record<string, unknown>]>) =>
      calls.flatMap(([name, args, body], i) => [
        { role: 'assistant' as const, content: '', toolCalls: [{ id: `c${i}`, name, args }] },
        { role: 'tool' as const, toolCallId: `c${i}`, content: JSON.stringify(body) },
      ]);
    const question = 'What should I do next on this incident?';
    const context = { incidentRef: 'INC-3' };
    expect(ask(question, all, { context }).toolCalls.map((c) => [c.name, c.args])).toEqual([
      ['get_incident', { ref: 'INC-3' }],
      ['find_similar_incidents', { ref: 'INC-3' }],
    ]);
    const r = demoComplete(
      [
        { role: 'user', content: question },
        ...turn([
          [
            'get_incident',
            { ref: 'INC-3' },
            {
              summary: 'INC-3 is active (SEV-2): Card payments failing [1]',
              facts: ['Linked alert #2 "Payments API error rate above 20%" (triggered) [2]'],
              sources: [{ ref: 1, title: 'INC-3: Card payments failing' }, { ref: 2, title: 'Alert #2: Payments API error rate above 20%' }],
              data: { key: 'INC-3', commander: null, resolvedAt: null, alerts: [{ id: 3, summary: 'p95', status: 'acknowledged' }, { id: 2, summary: 'Payments API', status: 'triggered' }] },
            },
          ],
          ['find_similar_incidents', { ref: 'INC-3' }, { summary: '1 similar past incident found', insight: 'A similar incident (INC-1) was caused by: stripe timeouts [3]', sources: [{ ref: 3, title: 'INC-1: Stripe outage' }] }],
          [
            'get_service',
            { name: 'payments' },
            { summary: 'payments health', insight: 'Its dependency stripe is failing 31% of calls [5]', sources: [{ ref: 4, title: 'APM: payments' }, { ref: 5, title: 'Service map' }] },
          ],
        ]),
      ],
      all,
      { ...hints, context },
      false,
    );
    expect(r.toolCalls).toEqual([]);
    const lines = r.text.split('\n');
    expect(lines[0]).toBe("Here's what I'd do next on INC-3:");
    expect(lines.filter((l) => /^\d\. /.test(l))).toEqual([
      '1. Acknowledge alert #2 [2], it is still paging (ask me to "acknowledge alert #2").',
      '2. Assign an incident commander for INC-3 [1] so one person coordinates the response.',
      "3. Check stripe's own status [5]; tighter timeouts, retries or a failover keep it from taking requests down.",
      '4. See whether what fixed INC-1 [3] applies here.',
      '5. Write what you find on the INC-3 timeline so everyone works from the same facts (ask me to "add a note to INC-3 saying …").',
    ]);
    expect(r.text).toContain('**Why**\n\n- Its dependency stripe is failing 31% of calls [5].');
  });

  it('suggests follow-ups from what it looked at', () => {
    const s = suggestionsFor({ outputs: [{ name: 'get_service', args: { name: 'checkout' }, output: null }], actions: [] }, 'How is checkout?', {}, true);
    expect(s).toEqual(['Why is checkout failing?', 'What changed in checkout in the last 6 hours?', 'Show checkout error logs']);
  });
});
