import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256 } from '../src/lib/crypto';
import { evalCondition, inWindow, jaccard, nextWindowStart, renderTemplate, summaryTokens, type EvalAlert } from '../src/paging/conditions';
import { normalizeInbound, parseMultipart, verifyMailgun } from '../src/paging/inbound';
import { parseEmailCommand, parseSmsReply } from '../src/paging/interactive';
import { PRESETS, mapEvent, presetMapping } from '../src/paging/mapping';
import { evaluateRules, type RuleRow } from '../src/paging/routing';
import { slackSignature } from '../src/paging/slack';
import type { RuleAction, RuleCondition, SourcePreset, TimeWindow } from '../src/shared/paging';

const NOW = new Date('2026-12-14T12:00:00Z'); // a Monday

function alert(over: Partial<EvalAlert> = {}): EvalAlert {
  return {
    summary: 'Checkout latency above 2s on pod checkout-7f9c',
    details: 'p99 2.4s for 5 minutes',
    severity: 'critical',
    source: 'monitor',
    serviceId: 'svc-checkout',
    dedupKey: null,
    monitor: { type: 'http', name: 'Checkout API', tags: ['team:payments', 'env:prod'] },
    meta: { region: 'eu-west-1', attempts: 7, labels: { team: 'payments' } },
    ...over,
  };
}

const check = (c: RuleCondition, a = alert(), now = NOW) => evalCondition(c, a, now).ok;

let seq = 0;
function rule(over: Partial<RuleRow> & { actions: RuleAction[] }): RuleRow {
  seq++;
  return {
    id: `rule-${seq}`,
    serviceId: null,
    name: `Rule ${seq}`,
    description: '',
    position: seq,
    enabled: true,
    matchMode: 'all',
    conditions: [],
    continueAfter: false,
    hits: 0,
    lastMatchedAt: null,
    createdBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  } as RuleRow;
}

function rules(global: RuleRow[], byService: Record<string, RuleRow[]> = {}) {
  return { global, byService: (id: string) => byService[id] ?? [] };
}

describe('conditions', () => {
  it('compares text case-insensitively unless asked not to', () => {
    expect(check({ field: 'severity', op: 'equals', value: 'CRITICAL' })).toBe(true);
    expect(check({ field: 'severity', op: 'equals', value: 'CRITICAL', caseSensitive: true })).toBe(false);
    expect(check({ field: 'summary', op: 'contains', value: 'LATENCY' })).toBe(true);
    expect(check({ field: 'summary', op: 'not_contains', value: 'latency' })).toBe(false);
    expect(check({ field: 'summary', op: 'starts_with', value: 'checkout' })).toBe(true);
    expect(check({ field: 'summary', op: 'ends_with', value: '7F9C' })).toBe(true);
    expect(check({ field: 'source', op: 'not_equals', value: 'email' })).toBe(true);
  });

  it('treats an invalid regular expression as matching nothing either way', () => {
    expect(check({ field: 'summary', op: 'matches', value: 'pod checkout-[0-9a-f]+$' })).toBe(true);
    expect(check({ field: 'summary', op: 'matches', value: '([' })).toBe(false);
    expect(check({ field: 'summary', op: 'not_matches', value: '([' })).toBe(false);
    expect(check({ field: 'summary', op: 'not_matches', value: '^disk' })).toBe(true);
  });

  it('accepts lists and comma strings for in / not_in', () => {
    expect(check({ field: 'severity', op: 'in', value: ['high', 'critical'] })).toBe(true);
    expect(check({ field: 'severity', op: 'in', value: 'warning, Critical' })).toBe(true);
    expect(check({ field: 'severity', op: 'not_in', value: 'warning,info' })).toBe(true);
    expect(check({ field: 'meta.region', op: 'not_in', value: ['eu-west-1'] })).toBe(false);
  });

  it('matches any element of list fields such as monitor tags', () => {
    expect(check({ field: 'monitor.tags', op: 'equals', value: 'env:prod' })).toBe(true);
    expect(check({ field: 'monitor.tags', op: 'starts_with', value: 'team:' })).toBe(true);
    expect(check({ field: 'monitor.tags', op: 'not_equals', value: 'env:prod' })).toBe(false);
    expect(check({ field: 'monitor.tags', op: 'exists' }, alert({ monitor: { type: 'http', name: 'x', tags: [] } }))).toBe(false);
    expect(check({ field: 'monitor.name', op: 'exists' }, alert({ monitor: null }))).toBe(false);
  });

  it('compares numbers and checks presence', () => {
    expect(check({ field: 'meta.attempts', op: 'gt', value: 5 })).toBe(true);
    expect(check({ field: 'meta.attempts', op: 'lt', value: 5 })).toBe(false);
    expect(check({ field: 'meta.missing', op: 'lt', value: 5 })).toBe(false);
    expect(check({ field: 'summary', op: 'gt', value: 1 })).toBe(false);
    expect(check({ field: 'meta.labels.team', op: 'exists' })).toBe(true);
    expect(check({ field: 'dedupKey', op: 'not_exists' })).toBe(true);
    expect(check({ field: 'meta.region', op: 'not_exists' })).toBe(false);
  });

  it('evaluates time-of-day windows in the window timezone', () => {
    const business: TimeWindow = { timezone: 'America/New_York', days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
    // 12:00 UTC on Monday is 07:00 in New York.
    const res = evalCondition({ field: 'time', op: 'within', value: business }, alert(), NOW);
    expect(res).toEqual({ ok: false, actual: 'Mon 07:00' });
    expect(check({ field: 'time', op: 'outside', value: business })).toBe(true);
    expect(check({ field: 'time', op: 'within', value: business }, alert(), new Date('2026-12-14T15:00:00Z'))).toBe(true);
  });

  it('handles overnight and all-day windows', () => {
    const nights: TimeWindow = { timezone: 'UTC', days: [5], start: '22:00', end: '06:00' };
    expect(inWindow(new Date('2026-12-18T23:30:00Z'), nights)).toBe(true); // Friday night
    expect(inWindow(new Date('2026-12-19T05:59:00Z'), nights)).toBe(true); // early Saturday belongs to Friday
    expect(inWindow(new Date('2026-12-19T06:00:00Z'), nights)).toBe(false);
    expect(inWindow(new Date('2026-12-18T05:00:00Z'), nights)).toBe(false); // Thursday night is not listed
    const weekend: TimeWindow = { timezone: 'UTC', days: [6, 7], start: '00:00', end: '00:00' };
    expect(inWindow(new Date('2026-12-20T13:00:00Z'), weekend)).toBe(true);
    expect(inWindow(NOW, weekend)).toBe(false);
    expect(inWindow(NOW, { timezone: 'UTC', days: [], start: '11:00', end: '13:00' })).toBe(true);
  });

  it('finds the next time a window opens', () => {
    const business: TimeWindow = { timezone: 'UTC', days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
    expect(nextWindowStart(NOW, business)?.toISOString()).toBe('2026-12-15T09:00:00.000Z');
    expect(nextWindowStart(new Date('2026-12-18T18:00:00Z'), business)?.toISOString()).toBe('2026-12-21T09:00:00.000Z');
    expect(nextWindowStart(new Date('2026-12-14T08:00:00Z'), business)?.toISOString()).toBe('2026-12-14T09:00:00.000Z');
  });

  it('renders templates with fallbacks', () => {
    const values: Record<string, unknown> = { host: 'db-1', empty: '', n: 3 };
    const resolve = (p: string) => values[p];
    expect(renderTemplate('{{host}} has {{n}} errors', resolve)).toBe('db-1 has 3 errors');
    expect(renderTemplate("{{empty || missing || 'unknown'}}", resolve)).toBe('unknown');
    expect(renderTemplate('{{missing}}!', resolve)).toBe('!');
    expect(renderTemplate('plain text', resolve)).toBe('plain text');
  });

  it('normalizes ids and numbers when comparing summaries', () => {
    const a = summaryTokens('Disk 91% full on db-1 (req 3f2a9c81d4e5b6a7)');
    const b = summaryTokens('Disk 97% full on db-2 (req 0a1b2c3d4e5f6a7b)');
    expect(a.has('id')).toBe(true);
    expect(a.has('n')).toBe(true);
    expect(jaccard(a, b)).toBe(1);
    expect(jaccard(summaryTokens('Disk full on db'), summaryTokens('Checkout latency high'))).toBe(0);
    expect(jaccard(new Set(), new Set())).toBe(1);
  });
});

describe('evaluateRules', () => {
  it('routes globally, then runs the destination service rules', () => {
    const route = rule({
      name: 'Payments to payments',
      conditions: [{ field: 'monitor.tags', op: 'equals', value: 'team:payments' }],
      actions: [{ type: 'route', serviceId: 'svc-payments' }],
    });
    const lower = rule({ serviceId: 'svc-payments', name: 'Warnings are low', conditions: [{ field: 'severity', op: 'equals', value: 'critical' }], actions: [{ type: 'set_urgency', urgency: 'low' }] });
    const ignored = rule({ serviceId: 'svc-checkout', name: 'Never runs', actions: [{ type: 'suppress', mode: 'drop' }] });
    const out = evaluateRules(alert(), { now: NOW, rules: rules([route], { 'svc-payments': [lower], 'svc-checkout': [ignored] }) });
    expect(out.serviceId).toBe('svc-payments');
    expect(out.routedFrom).toBe('svc-checkout');
    expect(out.urgency).toBe('low');
    expect(out.suppress).toBeNull();
    expect(out.matched).toEqual([
      { id: route.id, name: 'Payments to payments', scope: 'global' },
      { id: lower.id, name: 'Warnings are low', scope: 'service' },
    ]);
  });

  it('ignores route actions in service rules', () => {
    const r = rule({ serviceId: 'svc-checkout', actions: [{ type: 'route', serviceId: 'svc-payments' }] });
    const out = evaluateRules(alert(), { now: NOW, rules: rules([], { 'svc-checkout': [r] }) });
    expect(out.serviceId).toBe('svc-checkout');
    expect(out.routedFrom).toBeNull();
  });

  it('stops at the first match unless the rule continues, and skips disabled rules', () => {
    const disabled = rule({ enabled: false, actions: [{ type: 'suppress', mode: 'drop' }] });
    const first = rule({ continueAfter: true, actions: [{ type: 'note', text: 'Runbook: https://runbooks.example/checkout' }, { type: 'delay', minutes: 5 }] });
    const second = rule({ actions: [{ type: 'set_severity', severity: 'warning' }, { type: 'delay', minutes: 3 }] });
    const third = rule({ actions: [{ type: 'suppress', mode: 'record' }] });
    const out = evaluateRules(alert(), { now: NOW, rules: rules([disabled, first, second, third]) });
    expect(out.matched.map((m) => m.id)).toEqual([first.id, second.id]);
    expect(out.severity).toBe('warning');
    expect(out.delayMinutes).toBe(5);
    expect(out.suppress).toBeNull();
    expect(out.notes).toEqual([`${first.name}: Runbook: https://runbooks.example/checkout`]);
  });

  it('honours match mode any / all', () => {
    const conditions: RuleCondition[] = [
      { field: 'severity', op: 'equals', value: 'info' },
      { field: 'source', op: 'equals', value: 'monitor' },
    ];
    const all = evaluateRules(alert(), { now: NOW, rules: rules([rule({ conditions, actions: [{ type: 'suppress', mode: 'drop' }] })]) });
    const any = evaluateRules(alert(), { now: NOW, rules: rules([rule({ matchMode: 'any', conditions, actions: [{ type: 'suppress', mode: 'drop' }] })]) });
    expect(all.suppress).toBeNull();
    expect(any.suppress).toBe('drop');
  });

  it('extracts values into meta and uses them in templates', () => {
    const r = rule({
      actions: [
        { type: 'extract', source: 'summary', regex: 'pod (?<value>[\\w-]+)', target: 'labels.pod' },
        { type: 'extract', source: 'details', regex: 'p99 ([\\d.]+)s', target: 'p99' },
        { type: 'dedup_key', template: 'latency:{{meta.labels.pod}}' },
        { type: 'set_summary', template: "{{meta.labels.team || 'unknown'}}: slow checkout ({{meta.p99}}s)" },
      ],
    });
    const input = alert();
    const out = evaluateRules(input, { now: NOW, rules: rules([r]) });
    expect(out.meta).toMatchObject({ labels: { team: 'payments', pod: 'checkout-7f9c' }, p99: '2.4' });
    expect(out.dedupKey).toBe('latency:checkout-7f9c');
    expect(out.summary).toBe('payments: slow checkout (2.4s)');
    expect((input.meta.labels as Record<string, unknown>).pod).toBeUndefined();
  });

  it('caps delays at one day', () => {
    const r = rule({ actions: [{ type: 'delay', minutes: 5000 }] });
    expect(evaluateRules(alert(), { now: NOW, rules: rules([r]) }).delayMinutes).toBe(1440);
  });
});

describe('inbound source presets', () => {
  const map = (preset: SourcePreset, body: unknown = PRESETS[preset].sample, subject?: string) => {
    const s = subject ?? (preset === 'email' ? String((body as { subject?: string }).subject ?? '') : undefined);
    return mapEvent(presetMapping(preset), body, {}, s !== undefined ? { subject: s, preset } : {});
  };

  it.each([
    ['datadog', '[Triggered] High error rate on checkout-api', 'critical', 'datadog:c0ffee1234'],
    ['sentry', "TypeError: Cannot read properties of undefined (reading 'amount')", 'high', 'sentry:4210951562'],
    ['newrelic', 'checkout-api: Apdex below 0.85', 'critical', 'newrelic:a7b2c9d4-5e6f-4a1b-8c2d-3e4f5a6b7c8d'],
    ['zabbix', 'db-prod-02: High CPU utilization (over 90% for 5m)', 'high', 'zabbix:28541'],
    ['uptimerobot', 'Shop health is Down', 'critical', 'uptimerobot:793412345'],
    ['custom', 'Nightly ETL failed', 'high', 'job-482'],
  ] as const)('maps the %s sample', (preset, summary, severity, dedupKey) => {
    const ev = map(preset);
    expect(ev).toMatchObject({ action: 'trigger', summary, severity, dedupKey });
  });

  it('keeps Datadog monitor details and resolves on recovery', () => {
    const ev = map('datadog');
    expect(ev).toMatchObject({ meta: { monitorId: '48213977', tags: 'env:prod,service:checkout-api,team:payments' } });
    const recovered = map('datadog', { ...(PRESETS.datadog.sample as object), alert_transition: 'Recovered' });
    expect(recovered).toMatchObject({ action: 'resolve', dedupKey: 'datadog:c0ffee1234' });
  });

  it('maps state changes for New Relic, Zabbix and UptimeRobot', () => {
    expect(map('newrelic', { ...(PRESETS.newrelic.sample as object), state: 'CLOSED' })).toMatchObject({ action: 'resolve' });
    expect(map('newrelic', { ...(PRESETS.newrelic.sample as object), state: 'ACKNOWLEDGED' })).toMatchObject({ action: 'ack' });
    expect(map('zabbix', { ...(PRESETS.zabbix.sample as object), event_value: '0' })).toMatchObject({ action: 'resolve', dedupKey: 'zabbix:28541' });
    expect(map('uptimerobot', { ...(PRESETS.uptimerobot.sample as object), alertType: '2' })).toMatchObject({ action: 'resolve' });
  });

  it('dedups email alerts on the normalized subject and resolves on RESOLVED', () => {
    const dedupKey = `email:${sha256('nightly backup failed on db-prod-02').slice(0, 24)}`;
    expect(map('email')).toMatchObject({ action: 'trigger', summary: 'ALERT: Nightly backup failed on db-prod-02', severity: 'critical', dedupKey });
    const sample = PRESETS.email.sample as Record<string, unknown>;
    const resolved = map('email', { ...sample, subject: 'RESOLVED: Nightly backup failed on db-prod-02' });
    expect(resolved).toMatchObject({ action: 'resolve', dedupKey });
  });

  it('rejects events it cannot use', () => {
    expect(mapEvent({ summary: '{{title}}' }, { title: '' })).toMatchObject({ error: expect.any(String) });
    expect(mapEvent({ summary: '{{title}}', action: 'resolve' }, { title: 'x' })).toMatchObject({ error: expect.stringContaining('Cannot resolve') });
    const partial = mapEvent({ summary: '{{title}}', dedupKey: 'job:{{id}}' }, { title: 'x' });
    expect(partial).toMatchObject({ action: 'trigger', dedupKey: null });
  });
});

describe('interactive replies', () => {
  it('parses SMS commands', () => {
    expect(parseSmsReply('1a')).toEqual({ kind: 'code', code: 1, verb: 'ack' });
    expect(parseSmsReply(' #12 Close. ')).toEqual({ kind: 'code', code: 12, verb: 'resolve' });
    expect(parseSmsReply('3e')).toEqual({ kind: 'code', code: 3, verb: 'escalate' });
    expect(parseSmsReply('ack 4')).toEqual({ kind: 'code', code: 4, verb: 'ack' });
    expect(parseSmsReply('AA')).toEqual({ kind: 'all', verb: 'ack' });
    expect(parseSmsReply('resolve all!')).toEqual({ kind: 'all', verb: 'resolve' });
    expect(parseSmsReply('help')).toEqual({ kind: 'help' });
    expect(parseSmsReply('7')).toEqual({ kind: 'confirm', code: 7 });
    expect(parseSmsReply('Got it')).toEqual({ kind: 'confirm', code: null });
    expect(parseSmsReply('call me')).toEqual({ kind: 'unknown' });
  });

  it('reads the command from the first line of an email reply', () => {
    expect(parseEmailCommand('ack\n\nOn Mon, Dec 14 Opsvorn wrote:\n> Alert #4')).toBe('ack');
    expect(parseEmailCommand('\n  Resolved, it was a deploy.\n')).toBe('resolve');
    expect(parseEmailCommand('> quoted\nescalate please')).toBe('escalate');
    expect(parseEmailCommand('On Mon, Dec 14 Opsvorn wrote:\nack')).toBeNull();
    expect(parseEmailCommand('Thanks, looking now')).toBeNull();
    expect(parseEmailCommand('')).toBeNull();
  });
});

describe('inbound email webhooks', () => {
  it('normalizes Postmark, Mailgun, SendGrid and plain JSON', () => {
    const postmark = normalizeInbound({
      FromFull: { Email: 'Ada@Example.com' },
      ToFull: [{ Email: 'r-abc@in.opsvorn.test' }],
      Subject: 'Re: Alert #4',
      TextBody: 'ack\n> quoted',
      StrippedTextReply: 'ack',
      Headers: [{ Name: 'Auto-Submitted', Value: 'no' }],
    });
    expect(postmark).toEqual({ provider: 'postmark', from: 'ada@example.com', to: ['r-abc@in.opsvorn.test'], subject: 'Re: Alert #4', text: 'ack\n> quoted', reply: 'ack', autoReply: false });

    const mailgun = normalizeInbound({
      sender: 'Ada <ada@example.com>',
      recipient: 'r-abc@in.opsvorn.test',
      subject: 'Re: Alert',
      'body-plain': 'resolve\n> old',
      'stripped-text': 'resolve',
      'message-headers': JSON.stringify([['Auto-Submitted', 'auto-replied']]),
    });
    expect(mailgun).toMatchObject({ provider: 'mailgun', from: 'ada@example.com', to: ['r-abc@in.opsvorn.test'], reply: 'resolve', autoReply: true });

    const sendgrid = normalizeInbound({
      envelope: JSON.stringify({ to: ['alerts@in.opsvorn.test'], from: 'nagios@example.com' }),
      headers: 'Subject: x\nAuto-Submitted: no',
      charsets: '{}',
      subject: 'PROBLEM: disk',
      html: '<p>Disk <b>full</b></p>',
    });
    expect(sendgrid).toMatchObject({ provider: 'sendgrid', from: 'nagios@example.com', to: ['alerts@in.opsvorn.test'], autoReply: false });
    expect(sendgrid?.text).toContain('Disk');
    expect(sendgrid?.text).not.toContain('<b>');

    expect(normalizeInbound({ from: 'a@b.co', to: 'x@in.opsvorn.test, y@in.opsvorn.test', subject: 'Out of Office: back Monday', text: 'away' })).toMatchObject({
      provider: 'json',
      to: ['x@in.opsvorn.test', 'y@in.opsvorn.test'],
      autoReply: true,
    });
    expect(normalizeInbound({ hello: 'world' })).toBeNull();
  });

  it('parses multipart form bodies and skips attachments', () => {
    const boundary = 'xYzZY';
    const body = Buffer.from(
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="from"',
        '',
        'ada@example.com',
        `--${boundary}`,
        'Content-Disposition: form-data; name="attachment1"; filename="a.txt"',
        'Content-Type: text/plain',
        '',
        'file body',
        `--${boundary}`,
        'Content-Disposition: form-data; name="text"',
        '',
        'line one\r\nline two',
        `--${boundary}--`,
        '',
      ].join('\r\n'),
    );
    expect(parseMultipart(body, `multipart/form-data; boundary=${boundary}`)).toEqual({ from: 'ada@example.com', text: 'line one\r\nline two' });
    expect(() => parseMultipart(body, 'multipart/form-data')).toThrow(/boundary/);
  });

  it('verifies Mailgun signatures with a bounded clock skew', () => {
    const key = 'mailgun-signing-key';
    const timestamp = String(Math.floor(NOW.getTime() / 1000));
    const token = 'a'.repeat(50);
    const signature = crypto.createHmac('sha256', key).update(timestamp + token).digest('hex');
    expect(verifyMailgun({ timestamp, token, signature }, key, NOW.getTime())).toBe(true);
    expect(verifyMailgun({ timestamp, token, signature }, 'other-key', NOW.getTime())).toBe(false);
    expect(verifyMailgun({ timestamp, token, signature }, key, NOW.getTime() + 20 * 60_000)).toBe(false);
    expect(verifyMailgun({ timestamp, token, signature: 'nope' }, key, NOW.getTime())).toBe(false);
  });

  it('signs Slack requests the way Slack does', () => {
    const expected = `v0=${crypto.createHmac('sha256', 'shh').update('v0:1700000000:payload=%7B%7D').digest('hex')}`;
    expect(slackSignature('shh', '1700000000', 'payload=%7B%7D')).toBe(expected);
  });
});
