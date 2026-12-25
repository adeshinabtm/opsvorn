// CloudWatch alarms → alerts: SNS HTTPS deliveries (signature v1/v2, subscription confirmation,
// SubscribeURL/SigningCertURL validation) and unsigned EventBridge/raw alarm posts, end to end
// through a service's `cloudwatch` integration URL.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isSnsUrl, setSnsFetcher, type SnsFetchPurpose } from '../src/telemetry/aws/sns';
import { selfSignedCertificate, signSnsMessage, type SnsMessage as Sns } from './fixtures/aws/sns';
import { bootIntake, type Harness } from './intake-helpers';

// ---------------------------------------------------------------- self-signed certificates

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const DAY = 86_400_000;
const CERT_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-9c6465fa7f48f5cacd23014631ec1136.pem';
const EXPIRED_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-expired.pem';
const MISSING_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-missing.pem';
const CERTS: Record<string, string> = {
  [CERT_URL]: selfSignedCertificate(privateKey, publicKey, new Date(Date.now() - DAY), new Date(Date.now() + 30 * DAY)),
  [EXPIRED_URL]: selfSignedCertificate(privateKey, publicKey, new Date(Date.now() - 60 * DAY), new Date(Date.now() - DAY)),
};

// ---------------------------------------------------------------- SNS messages (signed as SNS documents it)

const ACCOUNT = '111122223333';
const TOPIC = `arn:aws:sns:us-east-1:${ACCOUNT}:opsvorn-alarms`;

const signed = (m: Sns, version: '1' | '2' = '1', certUrl = CERT_URL): Sns => signSnsMessage(m, privateKey, certUrl, version);

const notification = (message: string, extra: Sns = {}): Sns => ({
  Type: 'Notification',
  MessageId: randomUUID(),
  TopicArn: TOPIC,
  Message: message,
  Timestamp: new Date().toISOString(),
  UnsubscribeURL: `https://sns.us-east-1.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=${TOPIC}:sub-1`,
  ...extra,
});

let alarmClock = Date.parse('2024-10-27T19:30:00Z');
/** A CloudWatch alarm notification as SNS delivers it (Message is the alarm JSON). */
function alarmMessage(name: string, state: string, opts: { previous?: string; at?: number; description?: string; account?: string } = {}): string {
  const at = opts.at ?? (alarmClock += 60_000);
  return JSON.stringify({
    AlarmName: name,
    AlarmDescription: opts.description ?? 'Target 5XX responses on the web load balancer',
    AWSAccountId: opts.account ?? ACCOUNT,
    AlarmConfigurationUpdatedTimestamp: '2024-10-01T08:00:00.000+0000',
    NewStateValue: state,
    NewStateReason: `Threshold Crossed: 1 out of the last 1 datapoints [42.0 (27/10/24 19:29:00)] was ${state === 'OK' ? 'not ' : ''}greater than the threshold (10.0).`,
    StateChangeTime: new Date(at).toISOString().replace('Z', '+0000'),
    Region: 'US East (N. Virginia)',
    AlarmArn: `arn:aws:cloudwatch:us-east-1:${opts.account ?? ACCOUNT}:alarm:${name}`,
    OldStateValue: opts.previous ?? (state === 'OK' ? 'ALARM' : 'OK'),
    OKActions: [TOPIC],
    AlarmActions: [TOPIC],
    InsufficientDataActions: [],
    Trigger: {
      MetricName: 'HTTPCode_Target_5XX_Count',
      Namespace: 'AWS/ApplicationELB',
      StatisticType: 'Statistic',
      Statistic: 'SUM',
      Unit: null,
      Dimensions: [{ value: 'app/web/50dc6c495c0c9188', name: 'LoadBalancer' }],
      Period: 60,
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      ComparisonOperator: 'GreaterThanThreshold',
      Threshold: 10.0,
      TreatMissingData: 'missing',
      EvaluateLowSampleCountPercentile: '',
    },
  });
}

// ---------------------------------------------------------------- harness

let h: Harness;
let hookUrl: string;
let serviceId: number;
const fetched: Array<{ url: string; purpose: SnsFetchPurpose }> = [];
let confirmAnswer: { status: number; body: string } = { status: 200, body: '' };

beforeAll(async () => {
  h = await bootIntake();
  const service = await h.api('POST', '/services', { name: 'web' });
  serviceId = service.id;
  const key = await h.api('POST', `/services/${service.id}/integration-keys`, { name: 'AWS alarms', type: 'cloudwatch' });
  hookUrl = new URL(key.url).pathname;
  expect(hookUrl).toBe(`/api/v1/integrations/${key.token}/cloudwatch`);
  setSnsFetcher(async (url, purpose) => {
    fetched.push({ url, purpose });
    if (purpose === 'confirm') return confirmAnswer;
    if (url === MISSING_URL) throw new Error('connect ECONNREFUSED');
    return CERTS[url] ? { status: 200, body: CERTS[url]! } : { status: 404, body: 'Not Found' };
  });
});

afterAll(async () => {
  setSnsFetcher(null);
  await h?.close();
});

beforeEach(() => {
  fetched.length = 0;
  confirmAnswer = {
    status: 200,
    body: `<ConfirmSubscriptionResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><ConfirmSubscriptionResult><SubscriptionArn>${TOPIC}:2bcfbf39-05c3-41de-beaa-fcfcc21c8f55</SubscriptionArn></ConfirmSubscriptionResult><ResponseMetadata><RequestId>075ecce8-8dac-11e1-bf80-f781d96e9307</RequestId></ResponseMetadata></ConfirmSubscriptionResponse>`,
  };
});

/** Posts like SNS: a JSON document with Content-Type text/plain. */
const postSns = (m: Sns, query = '') =>
  h.send('POST', `${hookUrl}${query}`, JSON.stringify(m), {
    key: null,
    headers: { 'content-type': 'text/plain; charset=UTF-8', 'x-amz-sns-message-type': m.Type ?? '', 'x-amz-sns-message-id': m.MessageId ?? '', 'x-amz-sns-topic-arn': m.TopicArn ?? '' },
  });

const alert = (id: number) => h.api('GET', `/alerts/${id}`);

describe('SNS endpoint validation', () => {
  it('only trusts https://sns.<region>.amazonaws.com URLs', () => {
    expect(isSnsUrl('https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=y')).toBe(true);
    expect(isSnsUrl('https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-1.pem', { pem: true })).toBe(true);
    expect(isSnsUrl('https://sns.us-gov-west-1.amazonaws.com/x.pem', { pem: true })).toBe(true);
    for (const bad of [
      'https://sns.us-east-1.amazonaws.com.evil.com/?Action=ConfirmSubscription',
      'https://evil.com/sns.us-east-1.amazonaws.com/',
      'https://sns.us-east-1.amazonaws.com@evil.com/',
      'https://user:pw@sns.us-east-1.amazonaws.com/',
      'http://sns.us-east-1.amazonaws.com/',
      'https://sns.us-east-1.amazonaws.com:8443/',
      'https://sqs.us-east-1.amazonaws.com/',
      'https://xsns.us-east-1.amazonaws.com/',
      'https://sns.amazonaws.com/',
      'not a url',
    ]) {
      expect(isSnsUrl(bad), bad).toBe(false);
    }
    expect(isSnsUrl('https://sns.us-east-1.amazonaws.com/cert.txt', { pem: true })).toBe(false);
  });
});

describe('CloudWatch alarms via SNS', () => {
  it('confirms a signed subscription and records it', async () => {
    const subscribeUrl = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=2336412f37fb687f5d51e6e2425f004a`;
    const res = await postSns(
      signed({
        Type: 'SubscriptionConfirmation',
        MessageId: randomUUID(),
        Token: '2336412f37fb687f5d51e6e2425f004a',
        TopicArn: TOPIC,
        Message: `You have chosen to subscribe to the topic ${TOPIC}.\nTo confirm the subscription, visit the SubscribeURL included in this message.`,
        SubscribeURL: subscribeUrl,
        Timestamp: new Date().toISOString(),
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, confirmed: true, topicArn: TOPIC, subscriptionArn: `${TOPIC}:2bcfbf39-05c3-41de-beaa-fcfcc21c8f55` });
    expect(fetched).toEqual([
      { url: CERT_URL, purpose: 'certificate' },
      { url: subscribeUrl, purpose: 'confirm' },
    ]);

    const audit = await h.api('GET', '/audit?entityType=integration_key');
    expect(audit.entries.find((e: { action: string }) => e.action === 'integration.sns_subscribed')).toMatchObject({ meta: { topicArn: TOPIC } });
    const activity = await h.api('GET', '/aws/activity');
    expect(activity.snsSubscriptions).toEqual([expect.objectContaining({ topicArn: TOPIC, status: 'confirmed', awsAccountId: ACCOUNT, region: 'us-east-1' })]);
  });

  it('refuses lookalike SubscribeURLs, failed confirmations and unsubscribes quietly', async () => {
    const base = { Type: 'SubscriptionConfirmation', MessageId: randomUUID(), Token: 't', TopicArn: TOPIC, Message: 'confirm', Timestamp: new Date().toISOString() };
    const lookalike = await postSns(signed({ ...base, SubscribeURL: 'https://sns.us-east-1.amazonaws.com.evil.com/?Action=ConfirmSubscription&Token=t' }));
    expect(lookalike.statusCode).toBe(403);
    expect(lookalike.json().error).toContain('SubscribeURL must be');
    expect(fetched.some((f) => f.purpose === 'confirm')).toBe(false);

    confirmAnswer = { status: 403, body: '<ErrorResponse><Error><Type>Sender</Type><Code>AuthorizationError</Code><Message>denied</Message></Error></ErrorResponse>' };
    const refused = await postSns(signed({ ...base, MessageId: randomUUID(), SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=t' }));
    expect(refused.statusCode).toBe(502);
    expect(refused.json().error).toContain('HTTP 403 AuthorizationError');

    const unsubscribed = await postSns(signed({ ...base, Type: 'UnsubscribeConfirmation', MessageId: randomUUID(), SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=t' }, '2'));
    expect(unsubscribed.json()).toEqual({ ok: true, ignored: 'unsubscribe confirmation' });
    const activity = await h.api('GET', '/aws/activity');
    expect(activity.snsSubscriptions[0]).toMatchObject({ topicArn: TOPIC, status: 'unsubscribed' });
  });

  it('rejects unsigned, tampered and badly certified messages', async () => {
    const good = signed(notification(alarmMessage('checkout-5xx', 'ALARM')));
    const cases: Array<[Sns, number, string]> = [
      [{ ...good, Message: good.Message!.replace('ALARM', 'OK') }, 403, 'signature does not match'],
      [{ ...good, Signature: '' }, 403, 'no Signature'],
      [{ ...good, SignatureVersion: '3' }, 403, 'unsupported SignatureVersion'],
      [signed(notification(alarmMessage('a', 'ALARM')), '1', 'https://sns.us-east-1.amazonaws.com.evil.com/cert.pem'), 403, 'SigningCertURL must be'],
      [signed(notification(alarmMessage('a', 'ALARM')), '1', 'https://sns.us-east-1.amazonaws.com/cert.txt'), 403, 'SigningCertURL must be'],
      [signed(notification(alarmMessage('a', 'ALARM')), '2', EXPIRED_URL), 403, 'expired'],
      [signed(notification(alarmMessage('a', 'ALARM')), '1', MISSING_URL), 502, 'could not download the signing certificate'],
      [signed(notification(alarmMessage('a', 'ALARM')), '1', 'https://sns.us-east-1.amazonaws.com/unknown.pem'), 502, 'HTTP 404'],
    ];
    for (const [m, status, message] of cases) {
      const res = await postSns(m);
      expect(res.statusCode, message).toBe(status);
      expect(res.json().error).toContain(message);
    }
    // A v1 signature checked as v2 does not verify either.
    const v1 = signed(notification(alarmMessage('checkout-5xx', 'ALARM')), '1');
    expect((await postSns({ ...v1, SignatureVersion: '2' })).statusCode).toBe(403);
    expect((await h.api('GET', `/alerts?serviceId=${serviceId}`)).total).toBe(0);
  });

  it('opens an alert on ALARM and resolves it on OK (signature v1 and v2)', async () => {
    const fired = await postSns(signed(notification(alarmMessage('checkout-5xx', 'ALARM'), { Subject: 'ALARM: "checkout-5xx" in US East (N. Virginia)' }), '1'));
    expect(fired.statusCode).toBe(200);
    const body = fired.json();
    expect(body).toMatchObject({ ok: true, action: 'trigger', alarm: 'checkout-5xx', state: 'ALARM', created: true, dedupKey: `cloudwatch:arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:checkout-5xx` });

    const opened = await alert(body.alertId);
    expect(opened).toMatchObject({ status: 'triggered', severity: 'critical', source: 'cloudwatch', serviceId });
    expect(opened.summary).toMatch(/^ALARM: "checkout-5xx" in US East \(N\. Virginia\): Threshold Crossed/);
    expect(opened.details).toContain('Metric: AWS/ApplicationELB HTTPCode_Target_5XX_Count (in Opsvorn: aws.applicationelb.httpcode_target_5xx)');
    expect(opened.details).toContain('Condition: SUM of HTTPCode_Target_5XX_Count > 10 for 1 of 1 period of 60 s');
    expect(opened.details).toContain(`SNS topic: ${TOPIC}`);

    // A repeated ALARM (SNS retry or re-notification) dedups into the open alert.
    const again = await postSns(signed(notification(alarmMessage('checkout-5xx', 'ALARM', { previous: 'ALARM' })), '2'));
    expect(again.json()).toMatchObject({ alertId: body.alertId, created: false });

    const recovered = await postSns(signed(notification(alarmMessage('checkout-5xx', 'OK')), '2'));
    expect(recovered.json()).toMatchObject({ action: 'resolve', matched: 1, alertId: body.alertId });
    expect((await alert(body.alertId)).status).toBe('resolved');

    // A late, older ALARM delivered after the OK is ignored instead of re-opening the alert.
    const late = await postSns(signed(notification(alarmMessage('checkout-5xx', 'ALARM', { at: Date.parse('2024-10-27T19:00:00Z') }))));
    expect(late.json()).toEqual({ ok: true, ignored: 'an older state change than the last one received', alarm: 'checkout-5xx' });

    const activity = await h.api('GET', '/aws/activity');
    expect(activity.accounts.find((a: { awsAccountId: string }) => a.awsAccountId === ACCOUNT).alarms.count).toBeGreaterThanOrEqual(3);
  });

  it('handles INSUFFICIENT_DATA, severities, account filters and other topic messages', async () => {
    const insufficient = await postSns(signed(notification(alarmMessage('queue-depth', 'INSUFFICIENT_DATA'))));
    expect(insufficient.json()).toEqual({ ok: true, ignored: 'state INSUFFICIENT_DATA', alarm: 'queue-depth' });
    const triggered = await postSns(signed(notification(alarmMessage('[P3] queue-depth', 'INSUFFICIENT_DATA'))), '?insufficient_data=trigger');
    expect(triggered.json()).toMatchObject({ action: 'trigger', created: true });
    expect((await alert(triggered.json().alertId)).severity).toBe('warning');

    const tokenSeverity = await postSns(signed(notification(alarmMessage('db-cpu-p2', 'ALARM'))));
    expect((await alert(tokenSeverity.json().alertId)).severity).toBe('high');
    const described = await postSns(signed(notification(alarmMessage('disk-space', 'ALARM', { description: 'Root volume filling up. severity: info' }))));
    expect((await alert(described.json().alertId)).severity).toBe('info');
    const forced = await postSns(signed(notification(alarmMessage('db-cpu-p2-forced', 'ALARM'))), '?severity=warning');
    expect((await alert(forced.json().alertId)).severity).toBe('warning');

    const otherAccount = await postSns(signed(notification(alarmMessage('foreign', 'ALARM'))), '?aws_account=444455556666');
    expect(otherAccount.statusCode).toBe(403);
    expect(otherAccount.json().error).toContain('not in an allowed AWS account');
    const allowed = await postSns(signed(notification(alarmMessage('allowed', 'ALARM'))), `?aws_account=444455556666,${ACCOUNT}`);
    expect(allowed.statusCode).toBe(200);
    expect((await postSns(signed(notification(alarmMessage('x', 'ALARM'))), '?aws_account=12345')).statusCode).toBe(400);

    const budget = await postSns(signed(notification('AWS Budget Notification October 27, 2024\nAWS Account 111122223333\n\nDear AWS Customer,\n\nYou requested that we alert you when the ACTUAL Cost exceeds 80%.', { Subject: 'AWS Budgets: monthly has exceeded your alert threshold' })));
    expect(budget.json()).toMatchObject({ ok: true, action: 'trigger', created: true });
    const budgetAlert = await alert(budget.json().alertId);
    expect(budgetAlert).toMatchObject({ summary: 'AWS Budgets: monthly has exceeded your alert threshold', severity: 'warning' });
    expect(budgetAlert.details).toContain('You requested that we alert you');
  });
});

describe('unsigned alarm deliveries', () => {
  it('accepts EventBridge "CloudWatch Alarm State Change" events and raw alarm JSON', async () => {
    const event = (value: string, previous: string, at: string) => ({
      version: '0',
      id: randomUUID(),
      'detail-type': 'CloudWatch Alarm State Change',
      source: 'aws.cloudwatch',
      account: ACCOUNT,
      time: at,
      region: 'eu-west-1',
      resources: [`arn:aws:cloudwatch:eu-west-1:${ACCOUNT}:alarm:api-latency-p1`],
      detail: {
        alarmName: 'api-latency-p1',
        state: { value, reason: `Threshold Crossed (${value})`, timestamp: at.replace('Z', '+0000') },
        previousState: { value: previous, reason: 'before', timestamp: '2024-10-27T18:00:00.000+0000' },
        configuration: {
          description: 'p99 latency of the API',
          metrics: [{ id: 'm1', metricStat: { metric: { namespace: 'AWS/ApiGateway', name: 'Latency', dimensions: { ApiName: 'public' } }, period: 60, stat: 'p99' }, returnData: true }],
        },
      },
    });
    const fired = await h.send('POST', hookUrl, event('ALARM', 'OK', '2024-10-27T20:00:00Z'), { key: null });
    expect(fired.statusCode).toBe(200);
    expect(fired.json()).toMatchObject({ action: 'trigger', alarm: 'api-latency-p1', created: true });
    const opened = await alert(fired.json().alertId);
    expect(opened).toMatchObject({ severity: 'critical', status: 'triggered' });
    expect(opened.summary).toBe('ALARM: "api-latency-p1" in Europe (Ireland): Threshold Crossed (ALARM)');

    const resolved = await h.send('POST', hookUrl, event('OK', 'ALARM', '2024-10-27T20:05:00Z'), { key: null });
    expect(resolved.json()).toMatchObject({ action: 'resolve', matched: 1 });
    expect((await alert(fired.json().alertId)).status).toBe('resolved');

    // The alarm JSON of an SNS message posted directly (e.g. by a Lambda forwarding it).
    const raw = await h.send('POST', hookUrl, JSON.parse(alarmMessage('direct-post', 'ALARM')), { key: null });
    expect(raw.json()).toMatchObject({ action: 'trigger', created: true });

    const junk = await h.send('POST', hookUrl, { hello: 'world' }, { key: null });
    expect(junk.statusCode).toBe(400);
    expect(junk.json().error).toContain('Expected an SNS message');
    const unknown = await h.send('POST', '/api/v1/integrations/not-a-token/cloudwatch', event('ALARM', 'OK', '2024-10-27T20:00:00Z'), { key: null });
    expect(unknown.statusCode).toBe(404);
  });
});
