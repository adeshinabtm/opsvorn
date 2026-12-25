// Notification channel catalog: every definition builds well-formed, secret-free previews, and the
// stateful and signed channels behave like the real services against local fakes.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { awsSigningKey, clearGoogleTokens, signAws } from '../src/notify/channels/cloud';
import { fieldsOf, MASK, previewSpecs, validateDef } from '../src/notify/channels/define';
import { clearGraphTokens } from '../src/notify/channels/email';
import { channelDefs, channelDefsByType, extraProviders } from '../src/notify/channels/index';
import { SAMPLE_IDS, sampleMessage, type SampleId } from '../src/notify/channels/samples';
import { clearTicketCache, ticketMarker } from '../src/notify/channels/ticketing';
import { mqttPackets } from '../src/notify/channels/transport';
import type { BuildEnv, Config, RequestSpec } from '../src/notify/channels/types';
import { voiceScript } from '../src/notify/channels/util';
import { voiceAnswerXml } from '../src/notify/channels/voice';
import type { SendDeps } from '../src/notify/providers';
import { channelFixtures, fakeServer, testKeys } from './notify-helpers';

const BASE = 'https://opsvorn.example.com';
const NOW = new Date('2026-12-11T10:00:00Z');
const env: BuildEnv = { baseUrl: BASE, now: NOW, nonce: 'nonce123' };
const deps = { baseUrl: BASE, settings: {} } as SendDeps;
const DEDUP = 'monitor:00000000-0000-4000-8000-0000000000a1';
const fixtures = channelFixtures();

const msg = (id: SampleId) => sampleMessage(id, BASE, NOW);
const configOf = (type: string, extra: Config = {}): Config => ({ ...channelDefsByType[type]!.defaults, ...fixtures[type], ...extra });
const build = (type: string, id: SampleId, config = configOf(type), e: BuildEnv = env): RequestSpec[] => [channelDefsByType[type]!.build(config, msg(id), e)].flat();
const send = (type: string, config: Config, id: SampleId) => extraProviders[type]!.send(config, msg(id), deps);
const header = (spec: RequestSpec, name: string) => Object.entries(spec.headers).find(([k]) => k.toLowerCase() === name)?.[1];
const at = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], obj);

describe('channel definitions', () => {
  it('covers the catalog with unique types and a valid fixture for each', () => {
    expect(channelDefs.length).toBeGreaterThanOrEqual(83);
    expect(new Set(channelDefs.map((d) => d.type)).size).toBe(channelDefs.length);
    for (const def of channelDefs) {
      expect(fixtures[def.type], def.type).toBeDefined();
      expect(validateDef(def, fieldsOf(def), configOf(def.type)), def.type).toBeNull();
    }
  });

  it.each(channelDefs.map((d) => [d.type]))('%s builds well-formed requests for every sample', (type) => {
    expect(build(type, 'triggered').length, 'a trigger must send something').toBeGreaterThan(0);
    for (const id of SAMPLE_IDS) {
      for (const spec of build(type, id)) {
        if (spec.transport === 'mqtt' || spec.transport === 'syslog') {
          expect(spec.url).toMatch(/^(mqtts?|syslog):\/\/[^/]+/);
          continue;
        }
        expect(spec.url, `${id} url`).toMatch(/^https?:\/\//);
        expect(() => new URL(spec.url)).not.toThrow();
        expect(spec.method).toMatch(/^(GET|POST|PUT|PATCH|DELETE)$/);
        if (/json/.test(header(spec, 'content-type') ?? '') && spec.body !== undefined) expect(() => JSON.parse(spec.body!), `${id} body`).not.toThrow();
      }
    }
  });

  it.each(channelDefs.map((d) => [d.type]))('%s previews never show a secret', (type) => {
    const def = channelDefsByType[type]!;
    for (const id of ['triggered', 'resolved', 'test'] as const) {
      const text = JSON.stringify(previewSpecs(def, configOf(type), msg(id), env));
      expect(text).not.toMatch(/SECRET/);
      expect(text).not.toContain('PRIVATE KEY');
    }
  });

  it('honours the API base URL override on every channel that offers one', () => {
    const overridable = channelDefs.filter((d) => !d.noApiUrl);
    expect(overridable.length).toBeGreaterThan(20);
    for (const def of overridable) {
      const config = configOf(def.type, { apiUrl: 'http://127.0.0.1:1/' });
      for (const id of ['triggered', 'resolved'] as const) {
        for (const spec of build(def.type, id, config)) {
          if (spec.label === 'Fetch access token') continue;
          expect(spec.url, `${def.type} ${id}`).toMatch(/^http:\/\/127\.0\.0\.1:1\/(?!\/)/);
        }
      }
    }
  });

  it('masks secret headers and secret URLs in previews', () => {
    const [push] = previewSpecs(channelDefsByType.pushbullet!, configOf('pushbullet'), msg('triggered'), env);
    expect(push!.headers['access-token']).toBe(MASK);
    const [zulip] = previewSpecs(channelDefsByType.zulip!, configOf('zulip'), msg('triggered'), env);
    expect(zulip!.headers.authorization).toBe(`Basic ${MASK}`);
    const [ding] = previewSpecs(channelDefsByType.dingtalk!, configOf('dingtalk'), msg('triggered'), env);
    expect(ding!.url.startsWith(`https://oapi.dingtalk.com/${MASK}`)).toBe(true);
    const [hook] = previewSpecs(channelDefsByType.http!, configOf('http'), msg('triggered'), env);
    expect(hook!.headers['x-opsvorn-signature']).toMatch(/^sha256=<HMAC/);
  });
});

describe('incident tools map the alert lifecycle', () => {
  // [type, state field, trigger, resolve, ack (null: acknowledgements are not sent), dedup field]
  const table: Array<[string, string, string, string, string | null, string]> = [
    ['squadcast', 'status', 'trigger', 'resolve', null, 'event_id'],
    ['splunk_oncall', 'message_type', 'CRITICAL', 'RECOVERY', 'ACKNOWLEDGEMENT', 'entity_id'],
    ['signl4', 'X-S4-Status', 'new', 'resolved', 'acknowledged', 'X-S4-ExternalID'],
    ['grafana_oncall', 'state', 'alerting', 'ok', null, 'alert_uid'],
    ['ilert', 'eventType', 'ALERT', 'RESOLVE', 'ACCEPT', 'alertKey'],
    ['zenduty', 'alert_type', 'critical', 'resolved', 'acknowledged', 'entity_id'],
    ['pagertree', 'event_type', 'create', 'resolve', 'acknowledge', 'id'],
    ['incident_io', 'status', 'firing', 'resolved', null, 'deduplication_key'],
    ['rootly', 'data.attributes.status', 'triggered', 'resolved', null, 'data.attributes.external_id'],
    ['firehydrant', 'status', 'OPEN', 'CLOSED', null, 'idempotency_key'],
    ['xmatters', 'properties.Status', 'Triggered', 'Resolved', 'Acknowledged', 'properties.DedupKey'],
  ];

  it.each(table)('%s', (type, field, trigger, resolve, ack, dedupField) => {
    const body = (id: SampleId) => {
      const specs = build(type, id);
      expect(specs).toHaveLength(1);
      return JSON.parse(specs[0]!.body!) as unknown;
    };
    expect(at(body('triggered'), field)).toBe(trigger);
    expect(at(body('resolved'), field)).toBe(resolve);
    expect(at(body('triggered'), dedupField)).toBe(DEDUP);
    expect(at(body('resolved'), dedupField)).toBe(DEDUP);
    if (ack) expect(at(body('acknowledged'), field)).toBe(ack);
    else expect(build(type, 'acknowledged')).toEqual([]);
  });

  it('alerta keys events by dedup key and marks acknowledgements', () => {
    const [t] = build('alerta', 'triggered');
    expect(JSON.parse(t!.body!)).toMatchObject({ event: DEDUP, severity: 'critical' });
    expect(header(t!, 'authorization')).toBe('Key ALERTA-KEY-SECRET');
    expect(JSON.parse(build('alerta', 'resolved')[0]!.body!).severity).toBe('normal');
    expect(JSON.parse(build('alerta', 'acknowledged')[0]!.body!).status).toBe('ack');
  });

  it('GoAlert closes on recovery through its generic API', () => {
    const [t] = build('goalert', 'triggered');
    expect(t!.url).toBe('https://goalert.example.com/api/v2/generic/incoming?token=GOALERT-TOKEN-SECRET');
    const form = new URLSearchParams(t!.body);
    expect(form.get('dedup')).toBe(DEDUP);
    expect(form.get('action')).toBeNull();
    expect(new URLSearchParams(build('goalert', 'resolved')[0]!.body).get('action')).toBe('close');
    expect(build('goalert', 'acknowledged')).toEqual([]);
  });
});

describe('sending to local fakes', () => {
  let srv: Awaited<ReturnType<typeof fakeServer>>;
  const paths = () => srv.requests.map((r) => `${r.method} ${r.url.split('?')[0]}`);

  beforeAll(async () => {
    srv = await fakeServer();
  });
  afterAll(() => srv.close());
  beforeEach(() => {
    srv.requests.length = 0;
    srv.handle(() => undefined);
    clearTicketCache();
    clearGraphTokens();
    clearGoogleTokens();
  });

  it('Pushbullet posts a link push with its access token header', async () => {
    srv.handle(() => ({ json: { active: true, iden: 'ujpah72o0' } }));
    await send('pushbullet', configOf('pushbullet', { apiUrl: srv.url }), 'triggered');
    expect(paths()).toEqual(['POST /v2/pushes']);
    const [r] = srv.requests;
    expect(r!.headers['access-token']).toBe('o.PUSHBULLET-SECRET');
    expect(r!.json).toMatchObject({ type: 'link', title: msg('triggered').title, url: msg('triggered').url });
  });

  it('redacts secrets that straddle the error excerpt cut-off', async () => {
    srv.handle(() => ({ status: 500, text: `${'x'.repeat(190)}o.PUSHBULLET-SECRET` }));
    const err = (await send('pushbullet', configOf('pushbullet', { apiUrl: srv.url }), 'triggered').catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/^HTTP 500 from 127\.0\.0\.1:\d+: x{20}/);
    expect(err.message).not.toMatch(/PUSHBULL|SECRET/);
  });

  it('reports an unreachable service by host', async () => {
    await expect(send('pushbullet', configOf('pushbullet', { apiUrl: 'http://127.0.0.1:1' }), 'triggered')).rejects.toThrow(/Could not reach 127\.0\.0\.1:1/);
  });

  it('Vonage rejections in a 200 response fail the send', async () => {
    srv.handle(() => ({ json: { 'message-count': '1', messages: [{ status: '4', 'error-text': 'Bad Credentials' }] } }));
    await expect(send('vonage', configOf('vonage', { apiUrl: srv.url }), 'triggered')).rejects.toThrow(/rejected the message: status 4: Bad Credentials/);
    const form = new URLSearchParams(srv.requests[0]!.body);
    expect(form.get('api_key')).toBe('vonagekey');
    expect(form.get('to')).toBe('15551234567');
    expect(form.get('text')).toContain('Checkout API p99 latency above 2s');
  });

  it('Zulip errors in the response body fail the send', async () => {
    srv.handle(() => ({ json: { result: 'error', msg: "Stream 'ops' does not exist", code: 'STREAM_DOES_NOT_EXIST' } }));
    await expect(send('zulip', configOf('zulip', { siteUrl: srv.url }), 'triggered')).rejects.toThrow(/rejected the message: Stream 'ops' does not exist/);
    const [r] = srv.requests;
    expect(r!.url).toBe('/api/v1/messages');
    expect(r!.headers.authorization).toBe(`Basic ${Buffer.from('opsvorn-bot@acme.zulipchat.com:ZULIP-KEY-SECRET').toString('base64')}`);
    expect(Object.fromEntries(new URLSearchParams(r!.body))).toMatchObject({ type: 'stream', to: 'ops', topic: 'alerts' });
  });

  it('GitHub issues: one issue per alert, closed on recovery and reopened when it fires again', async () => {
    const config = configOf('github_issues', { apiUrl: srv.url, labels: 'opsvorn, incident' });
    const marker = ticketMarker(msg('triggered'));
    let state: 'none' | 'open' | 'closed' = 'none';
    srv.handle((r) => {
      if (r.method === 'GET') return { json: { total_count: state === 'none' ? 0 : 1, items: state === 'none' ? [] : [{ number: 42, state }] } };
      if (r.url === '/repos/acme/ops/issues') {
        state = 'open';
        return { status: 201, json: { number: 42, state: 'open' } };
      }
      if (r.method === 'PATCH') state = (r.json as { state: 'open' | 'closed' }).state;
      return { status: r.method === 'PATCH' ? 200 : 201, json: { id: 1 } };
    });

    await send('github_issues', config, 'triggered');
    expect(paths()).toEqual(['GET /search/issues', 'POST /repos/acme/ops/issues']);
    expect(new URL(srv.requests[0]!.url, srv.url).searchParams.get('q')).toBe(`"${marker}" repo:acme/ops is:issue in:body`);
    const create = srv.requests[1]!;
    expect(create.headers.authorization).toBe('Bearer ghp_GITHUB-TOKEN-SECRET');
    expect(create.headers['user-agent']).toBe('Opsvorn');
    expect(create.json).toMatchObject({ title: msg('triggered').title, labels: ['opsvorn', 'incident'] });
    expect((create.json as { body: string }).body).toContain(marker);

    srv.requests.length = 0;
    await send('github_issues', config, 'resolved');
    expect(paths()).toEqual(['POST /repos/acme/ops/issues/42/comments', 'PATCH /repos/acme/ops/issues/42']);
    expect(srv.requests[1]!.json).toEqual({ state: 'closed', state_reason: 'completed' });

    // After a restart the issue is found again by its marker and reopened instead of duplicated.
    clearTicketCache();
    srv.requests.length = 0;
    await send('github_issues', config, 'triggered');
    expect(paths()).toEqual(['GET /search/issues', 'PATCH /repos/acme/ops/issues/42', 'POST /repos/acme/ops/issues/42/comments']);
    expect(srv.requests[1]!.json).toEqual({ state: 'open' });
  });

  it('GitHub issues: a recovery without an issue sends nothing more', async () => {
    srv.handle(() => ({ json: { total_count: 0, items: [] } }));
    await send('github_issues', configOf('github_issues', { apiUrl: srv.url }), 'resolved');
    expect(paths()).toEqual(['GET /search/issues']);
  });

  it('Better Stack acknowledges and resolves the incident it opened', async () => {
    const config = configOf('betterstack', { apiUrl: srv.url, apiToken: 'BETTERSTACK-FLOW-SECRET' });
    srv.handle((r) => (r.url === '/api/v2/incidents' ? { status: 201, json: { data: { id: '9001', type: 'incident' } } } : { json: { data: { id: '9001' } } }));
    await send('betterstack', config, 'triggered');
    await send('betterstack', config, 'acknowledged');
    await send('betterstack', config, 'resolved');
    await send('betterstack', config, 'resolved');
    expect(paths()).toEqual(['POST /api/v2/incidents', 'POST /api/v2/incidents/9001/acknowledge', 'POST /api/v2/incidents/9001/resolve']);
    expect(srv.requests[0]!.json).toMatchObject({ requester_email: 'opsvorn@example.com', name: msg('triggered').title, critical_alert: true });
    expect(srv.requests[0]!.headers.authorization).toBe('Bearer BETTERSTACK-FLOW-SECRET');
  });

  it('Microsoft Graph fetches an app token once and reuses it', async () => {
    const config = configOf('microsoft_graph', { apiUrl: srv.url, loginUrl: srv.url });
    srv.handle((r) => (r.url.endsWith('/oauth2/v2.0/token') ? { json: { token_type: 'Bearer', access_token: 'graph-access-token', expires_in: 3599 } } : { status: 202, text: '' }));
    await send('microsoft_graph', config, 'triggered');
    await send('microsoft_graph', config, 'resolved');
    expect(paths()).toEqual([
      'POST /contoso.onmicrosoft.com/oauth2/v2.0/token',
      'POST /v1.0/users/alerts%40contoso.com/sendMail',
      'POST /v1.0/users/alerts%40contoso.com/sendMail',
    ]);
    expect(Object.fromEntries(new URLSearchParams(srv.requests[0]!.body))).toEqual({
      client_id: '11111111-2222-3333-4444-555555555555',
      client_secret: 'GRAPH-CLIENT-SECRET',
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    const mail = srv.requests[1]!;
    expect(mail.headers.authorization).toBe('Bearer graph-access-token');
    expect(mail.json).toMatchObject({ message: { toRecipients: [{ emailAddress: { address: 'oncall@contoso.com' } }] }, saveToSentItems: false });
  });

  it('Google Sheets exchanges a signed service-account JWT and appends RAW rows', async () => {
    const { serviceAccount, publicKey } = testKeys();
    const sa = { ...(JSON.parse(serviceAccount) as Record<string, string>), token_uri: `${srv.url}/token` };
    const config = configOf('google_sheets', { apiUrl: srv.url, serviceAccount: JSON.stringify(sa) });
    srv.handle((r) => (r.url === '/token' ? { json: { access_token: 'ya29.sheets-token', expires_in: 3599, token_type: 'Bearer' } } : { json: { updates: { updatedRows: 1 } } }));
    await send('google_sheets', config, 'triggered');
    await send('google_sheets', config, 'resolved');

    expect(paths().map(decodeURIComponent)).toEqual([
      'POST /token',
      "POST /v4/spreadsheets/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/values/'Sheet1'!A1:append",
      "POST /v4/spreadsheets/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/values/'Sheet1'!A1:append",
    ]);
    const form = new URLSearchParams(srv.requests[0]!.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [head, claims, sig] = form.get('assertion')!.split('.') as [string, string, string];
    expect(crypto.verify('RSA-SHA256', Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toMatchObject({ alg: 'RS256', typ: 'JWT' });
    const c = JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, unknown>;
    expect(c).toMatchObject({ iss: 'opsvorn@opsvorn-test.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/spreadsheets', aud: `${srv.url}/token` });
    expect(Number(c.exp) - Number(c.iat)).toBe(3600);

    const append = srv.requests[1]!;
    expect(new URL(append.url, srv.url).searchParams.get('valueInputOption')).toBe('RAW');
    expect(append.headers.authorization).toBe('Bearer ya29.sheets-token');
    const [row] = (append.json as { values: string[][] }).values;
    expect(row!.slice(1, 4)).toEqual(['triggered', 'critical', msg('triggered').title]);
    expect(row!.slice(6, 8)).toEqual(['1287', '00000000-0000-4000-8000-0000000000a1']);
    expect((srv.requests[2]!.json as { values: string[][] }).values[0]![1]).toBe('resolved');
  });

  it('custom HTTP renders its templates and signs "<timestamp>.<body>"', async () => {
    const config = configOf('http', { url: `${srv.url}/hook/{{alertId}}?state={{state}}`, headers: 'X-Team: sre\nX-Alert: {{alertId}}', authHeaderName: 'X-Api-Key', authHeaderValue: 'HTTP-HEADER-SECRET' });
    await send('http', config, 'triggered');
    const [r] = srv.requests;
    expect(r!.url).toBe('/hook/1287?state=triggered');
    expect(r!.json).toEqual({ title: msg('triggered').title, state: 'triggered' });
    expect(r!.headers).toMatchObject({ 'x-team': 'sre', 'x-alert': '1287', 'x-api-key': 'HTTP-HEADER-SECRET', 'user-agent': 'Opsvorn-Notify/1.0' });
    const ts = r!.headers['x-opsvorn-timestamp'] as string;
    expect(Math.abs(Number(ts) - Date.now() / 1000)).toBeLessThan(60);
    expect(r!.headers['x-opsvorn-signature']).toBe(`sha256=${crypto.createHmac('sha256', 'HTTP-SIGNING-SECRET').update(`${ts}.${r!.body}`).digest('hex')}`);

    srv.requests.length = 0;
    await send('http', configOf('http', { url: `${srv.url}/ping`, method: 'GET' }), 'triggered');
    expect(srv.requests[0]!.method).toBe('GET');
    expect(srv.requests[0]!.body).toBe('');
  });
});

describe('signatures', () => {
  it('DingTalk signs the webhook URL with timestamp and HMAC', () => {
    const [spec] = build('dingtalk', 'triggered');
    const url = new URL(spec!.url);
    const ts = String(NOW.getTime());
    expect(url.searchParams.get('access_token')).toBe('DING-TOKEN-SECRET');
    expect(url.searchParams.get('timestamp')).toBe(ts);
    expect(url.searchParams.get('sign')).toBe(crypto.createHmac('sha256', 'SECDING-SIGN-SECRET').update(`${ts}\nSECDING-SIGN-SECRET`).digest('base64'));
    expect(JSON.parse(spec!.body!).at).toEqual({ atMobiles: ['13800000000'], isAtAll: false });
  });

  it('Feishu signs the body with timestamp and HMAC', () => {
    const body = JSON.parse(build('feishu', 'triggered')[0]!.body!) as Record<string, unknown>;
    const ts = String(Math.floor(NOW.getTime() / 1000));
    expect(body.timestamp).toBe(ts);
    expect(body.sign).toBe(crypto.createHmac('sha256', `${ts}\nFEISHU-SIGN-SECRET`).update('').digest('base64'));
    expect(body.msg_type).toBe('interactive');
  });

  it('AWS Signature Version 4 matches the published IAM example', () => {
    const spec: RequestSpec = {
      method: 'GET',
      url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    };
    const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
    const when = new Date('2015-08-30T12:36:00Z');
    expect(awsSigningKey(creds.secretAccessKey, '20150830', 'us-east-1', 'iam').toString('hex')).toBe('c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9');
    const signed = signAws(spec, creds, 'us-east-1', 'iam', when);
    expect(signed.headers['x-amz-date']).toBe('20150830T123600Z');
    expect(signed.headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );
    expect(signAws(spec, creds, 'us-east-1', 'iam', when, true).headers.authorization).toMatch(/Signature=<SigV4 signature>$/);
  });

  it('voice calls carry a signed, expiring call script', () => {
    const [spec] = build('plivo_voice', 'triggered', configOf('plivo_voice'), { ...env, now: new Date() });
    const answer = new URL((JSON.parse(spec!.body!) as { answer_url: string }).answer_url);
    expect(`${answer.origin}${answer.pathname}`).toBe(`${BASE}/api/v1/notify/voice/answer`);
    const token = answer.searchParams.get('t')!;
    const xml = voiceAnswerXml('plivo', token);
    expect(xml).toContain('<Speak loop="2"');
    expect(xml).toContain('This is Opsvorn with a critical alert. Alert 1287: Checkout API p99 latency above 2s, on the Checkout service. Check Opsvorn for details.');
    expect(voiceScript(msg('test'))).toBe('This is a test call from Opsvorn. Opsvorn test notification: this destination works. Check Opsvorn for details.');
    expect(voiceAnswerXml('texml', token)).toContain('<Say');
    expect(voiceAnswerXml('plivo', `${token}x`)).toBeNull();
    const [old] = build('plivo_voice', 'triggered', configOf('plivo_voice'), { ...env, now: new Date(Date.now() - 2 * 3600_000) });
    expect(voiceAnswerXml('plivo', new URL((JSON.parse(old!.body!) as { answer_url: string }).answer_url).searchParams.get('t')!)).toBeNull();
    expect(build('plivo_voice', 'resolved')).toEqual([]);
    expect(build('plivo_voice', 'acknowledged')).toEqual([]);
  });
});

describe('MQTT and syslog transports', () => {
  async function fakeBroker(returnCode = 0) {
    const seen: Array<{ type: number; flags: number; body: Buffer }> = [];
    const server = net.createServer((sock) => {
      sock.on('error', () => {});
      let buf: Buffer = Buffer.alloc(0);
      sock.on('data', (chunk: Buffer) => {
        const { packets, rest } = mqttPackets(Buffer.concat([buf, chunk]));
        buf = rest;
        for (const p of packets) {
          seen.push(p);
          if (p.type === 1) sock.write(Buffer.from([0x20, 2, 0, returnCode]));
          if (p.type === 3 && p.flags & 0x02) {
            const topicLen = p.body.readUInt16BE(0);
            sock.write(Buffer.concat([Buffer.from([0x40, 2]), p.body.subarray(2 + topicLen, 4 + topicLen)]));
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { port, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  it('publishes at QoS 1 with credentials and waits for PUBACK', async () => {
    const broker = await fakeBroker();
    try {
      await send('mqtt', configOf('mqtt', { brokerUrl: `mqtt://127.0.0.1:${broker.port}`, topic: 'opsvorn/alerts/{{severity}}', qos: '1' }), 'triggered');
      const connect = broker.seen.find((p) => p.type === 1)!;
      expect(connect.body.subarray(2, 6).toString()).toBe('MQTT');
      expect(connect.body[7]).toBe(0xc2);
      const idLen = connect.body.readUInt16BE(10);
      expect(connect.body.subarray(12, 12 + idLen).toString()).toMatch(/^opsvorn-[0-9a-f]{12}$/);
      expect(connect.body.includes(Buffer.from('MQTT-PASSWORD-SECRET'))).toBe(true);

      const publish = broker.seen.find((p) => p.type === 3)!;
      expect(publish.flags).toBe(0x02);
      const topicLen = publish.body.readUInt16BE(0);
      expect(publish.body.subarray(2, 2 + topicLen).toString()).toBe('opsvorn/alerts/critical');
      expect(publish.body.readUInt16BE(2 + topicLen)).toBe(1);
      expect(JSON.parse(publish.body.subarray(4 + topicLen).toString())).toMatchObject({ source: 'opsvorn', state: 'triggered', severity: 'critical', alert_id: 1287, dedup_key: DEDUP });
      await vi.waitFor(() => expect(broker.seen.map((p) => p.type)).toEqual([1, 3, 14]));
    } finally {
      await broker.close();
    }
  });

  it('reports a refused connection without the password', async () => {
    const broker = await fakeBroker(5);
    try {
      const err = (await send('mqtt', configOf('mqtt', { brokerUrl: `mqtt://127.0.0.1:${broker.port}` }), 'triggered').catch((e: Error) => e)) as Error;
      expect(err.message).toBe('MQTT broker refused the connection: not authorized');
      expect(broker.seen.some((p) => p.type === 3)).toBe(false);
    } finally {
      await broker.close();
    }
  });

  it('syslog sends one RFC 5424 datagram over UDP', async () => {
    const sock = dgram.createSocket('udp4');
    const got = new Promise<Buffer>((resolve) => sock.once('message', resolve));
    await new Promise<void>((resolve) => sock.bind(0, '127.0.0.1', resolve));
    try {
      await send('syslog', configOf('syslog', { host: '127.0.0.1', port: sock.address().port, protocol: 'udp' }), 'triggered');
      const line = (await got).toString('utf8');
      expect(line).toMatch(
        /^<130>1 \d{4}-\d\d-\d\dT[\d:.]+Z opsvorn\.example\.com opsvorn - triggered \[opsvorn@32473 state="triggered" severity="critical" alertId="1287" monitorId="00000000-0000-4000-8000-0000000000a1" url="https:\/\/opsvorn\.example\.com\/[^"]+"\] /,
      );
      expect(line).toContain('Checkout API p99 latency above 2s');
    } finally {
      sock.close();
    }
  });

  it('syslog frames TCP lines with octet counting', async () => {
    const server = net.createServer();
    const received = new Promise<Buffer>((resolve) =>
      server.on('connection', (sock) => {
        sock.on('error', () => {});
        const chunks: Buffer[] = [];
        sock.on('data', (c: Buffer) => chunks.push(c));
        sock.on('end', () => resolve(Buffer.concat(chunks)));
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await send('syslog', configOf('syslog', { host: '127.0.0.1', port: (server.address() as AddressInfo).port, protocol: 'tcp', appName: 'checkout' }), 'resolved');
      const frame = (await received).toString('utf8');
      const m = /^(\d+) /.exec(frame)!;
      const line = frame.slice(m[0].length);
      expect(Number(m[1])).toBe(Buffer.byteLength(line));
      expect(line).toMatch(/^<133>1 \S+ opsvorn\.example\.com checkout - resolved \[opsvorn@32473 state="resolved"/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
