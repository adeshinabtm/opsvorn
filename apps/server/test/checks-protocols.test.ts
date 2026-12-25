// Protocol checks end to end against the in-process fakes in checks-fakes*.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCheck, validateConfig, type RunOutcome } from '../src/checks/index';
import { protocolDefaults, PROTOCOL_SPECS } from '../src/shared/protocols';
import { PROTOCOL_TYPES, type MonitorType } from '../src/shared/types';
import { closedPort, fakeKafka, fakeMongo, fakeMqtt, fakeMssql, fakeMysql, fakePostgres, fakeRabbit, fakeRedis, fakeSilent, pki } from './checks-fakes';
import { container, fakeDocker, fakeFtp, fakeImap, fakeLdap, fakeMinecraftJava, fakePop3, fakeSmtp, fakeSsh } from './checks-fakes-mail';
import { closedUdpPort, fakeBedrock, fakeGrpc, fakeNtp, fakeRadius, fakeSnmp, fakeSteam, fakeUdpEcho, fakeWebSocket, SNMP_SYS_NAME, SNMP_SYS_UPTIME } from './checks-fakes-net';

const open: Array<{ close(): Promise<void> }> = [];

async function use<T extends { close(): Promise<void> }>(pending: Promise<T>): Promise<T> {
  const fake = await pending;
  open.push(fake);
  return fake;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close().catch(() => undefined)));
});

const run = (type: MonitorType, config: Record<string, unknown>, timeoutMs = 3000) => runCheck(type, config, { timeoutMs });
const facts = (o: RunOutcome): Record<string, string> => Object.fromEntries((o.details?.facts ?? []).map((f) => [f.label, f.value]));
const transcript = (o: RunOutcome): string => (o.details?.transcript ?? []).join('\n');

function expectUp(o: RunOutcome, message?: RegExp): void {
  expect(o.message).not.toBe('');
  expect({ status: o.status, message: o.message }).toMatchObject({ status: 'up' });
  if (message) expect(o.message).toMatch(message);
}

function expectDown(o: RunOutcome, message: RegExp): void {
  expect({ status: o.status, message: o.message }).toMatchObject({ status: 'down' });
  expect(o.message).toMatch(message);
}

describe('protocol specs', () => {
  it('declares every protocol type with a label, group, help and valid defaults', () => {
    for (const type of PROTOCOL_TYPES) {
      const spec = PROTOCOL_SPECS[type];
      expect(spec.type).toBe(type);
      expect(spec.label.length).toBeGreaterThan(1);
      expect(spec.help.length).toBeGreaterThan(20);
      const keys = spec.fields.map((f) => f.key);
      expect(new Set(keys).size).toBe(keys.length);
      // Defaults alone fail only on required fields, never on a shape error.
      const v = validateConfig(type, protocolDefaults(type));
      if (!v.ok) expect(v.error).toMatch(/is required/);
    }
  });

  it('validates with the spec rules and strips unknown keys', () => {
    expect(validateConfig('postgres', {})).toEqual({ ok: false, error: 'Host is required' });
    const tooBig = validateConfig('redis', { host: 'cache', port: 70_000 });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error).toMatch(/^port: /);
    expect(validateConfig('websocket', { url: 'https://example.com/socket' })).toEqual({ ok: false, error: 'URL must be a ws:// or wss:// URL' });
    expect(validateConfig('kafka', { brokers: 'kafka-1' })).toEqual({ ok: false, error: 'Bootstrap brokers: Use host:port, comma-separated' });
    expect(validateConfig('mqtt', { host: 'bad host!' }).ok).toBe(false);
    expect(validateConfig('ldap', { host: 'ldap.internal', security: 'ssl' }).ok).toBe(false);
    const ok = validateConfig('redis', { host: 'cache.internal', port: 6380, junk: true, key: null });
    expect(ok).toEqual({ ok: true, config: { host: 'cache.internal', port: 6380 } });
  });

  it('reports a refused connection and a server that never answers', async () => {
    expectDown(await run('smtp', { host: '127.0.0.1', port: await closedPort(), security: 'none' }), /ECONNREFUSED/);
    const silent = await use(fakeSilent());
    expectDown(await run('redis', { host: silent.host, port: silent.port }, 400), /^Timeout after 400ms$/);
  });
});

describe('postgres', () => {
  it('authenticates with SCRAM and runs the query', async () => {
    const pg = await use(fakePostgres({ password: 'hunter2', value: '42' }));
    const o = await run('postgres', { host: pg.host, port: pg.port, username: 'opsvorn', password: 'hunter2', database: 'app', query: 'SELECT count(*) FROM jobs', condition: 'gte', expected: '40' });
    expectUp(o, /^SELECT returned "?42"?$/);
    expect(facts(o)['Server version']).toBe('16.2');
    expect(facts(o).Role).toBe('primary');
    expect(transcript(o)).not.toContain('hunter2');
  });

  it('fails on a wrong password, a failing query, a comparison and a slow statement', async () => {
    const pg = await use(fakePostgres({ password: 'hunter2', standby: true }));
    const base = { host: pg.host, port: pg.port, username: 'opsvorn' };
    expectDown(await run('postgres', { ...base, password: 'nope' }), /password authentication failed for user "opsvorn" \(SQLSTATE 28P01\)/);
    expectDown(await run('postgres', { ...base, password: 'hunter2', query: 'SELECT * FROM nope' }), /42P01/);
    expectDown(await run('postgres', { ...base, password: 'hunter2', condition: 'eq', expected: '2' }), /Value "1" is not equal to "2"/);
    const standby = await run('postgres', { ...base, password: 'hunter2' });
    expect(facts(standby).Role).toBe('hot standby (read-only)');
    const slow = await use(fakePostgres({ queryDelayMs: 2000 }));
    expectDown(await run('postgres', { host: slow.host, port: slow.port }, 600), /Timeout|timeout/);
  });

  it('negotiates TLS and enforces verification only in verify mode', async () => {
    const pg = await use(fakePostgres({ ssl: true }));
    const o = await run('postgres', { host: pg.host, port: pg.port, ssl: 'require', minDaysRemaining: 7 });
    expectUp(o);
    expect(o.details?.cert?.subject).toBe('localhost');
    expectDown(await run('postgres', { host: pg.host, port: pg.port, ssl: 'verify' }), /certificate/i);
  });
});

describe('mysql', () => {
  it('logs in with caching_sha2_password fast auth and checks the value', async () => {
    const my = await use(fakeMysql({ user: 'app', password: 'pw', value: '7' }));
    const o = await run('mysql', { host: my.host, port: my.port, username: 'app', password: 'pw', query: 'SELECT 7', condition: 'eq', expected: '7' });
    expectUp(o, /^8\.0\.36 · query returned "?7"?$/);
    expect(facts(o).Authentication).toBe('app via caching_sha2_password');
    expect(transcript(o)).toContain('fast auth success');
  });

  it('falls back to full authentication with the RSA key and follows an auth switch', async () => {
    const full = await use(fakeMysql({ user: 'app', password: 'pw', fastAuth: false }));
    const o = await run('mysql', { host: full.host, port: full.port, username: 'app', password: 'pw' });
    expectUp(o);
    expect(transcript(o)).toContain('password (RSA encrypted)');
    const sw = await use(fakeMysql({ user: 'app', password: 'pw', switchTo: 'mysql_native_password' }));
    const switched = await run('mysql', { host: sw.host, port: sw.port, username: 'app', password: 'pw' });
    expectUp(switched);
    expect(facts(switched).Authentication).toBe('app via mysql_native_password');
  });

  it('rejects bad credentials, cleartext passwords without TLS and missing tables', async () => {
    const my = await use(fakeMysql({ user: 'app', password: 'pw' }));
    expectDown(await run('mysql', { host: my.host, port: my.port, username: 'app', password: 'wrong' }), /Access denied for user 'app'/);
    expectDown(await run('mysql', { host: my.host, port: my.port, username: 'app', password: 'pw', query: 'SELECT * FROM nope' }), /doesn't exist/);
    const clear = await use(fakeMysql({ user: 'app', password: 'pw', plugin: 'mysql_clear_password' }));
    expectDown(await run('mysql', { host: clear.host, port: clear.port, username: 'app', password: 'pw' }), /sends the password in clear text; enable TLS/);
  });

  it('upgrades to TLS before the handshake response', async () => {
    const my = await use(fakeMysql({ user: 'app', password: 'pw', tls: true, fastAuth: false }));
    const o = await run('mysql', { host: my.host, port: my.port, username: 'app', password: 'pw', tls: true, ignoreTls: true });
    expectUp(o);
    expect(transcript(o)).toContain('TLS established');
    expectDown(await run('mysql', { host: my.host, port: my.port, username: 'app', password: 'pw', tls: true }), /TLS certificate not trusted/);
  });
});

describe('mssql', () => {
  it('reads the version and encryption mode from the pre-login response', async () => {
    const on = await use(fakeMssql());
    expectUp(await run('mssql', { host: on.host, port: on.port }), /^SQL Server 16\.0\.\d+ \(2022\), encryption on$/);
    const none = await use(fakeMssql({ encryption: 2 }));
    expectUp(await run('mssql', { host: none.host, port: none.port }), /encryption not supported/);
    expectDown(await run('mssql', { host: none.host, port: none.port, requireEncryption: true }), /^The server does not support encryption$/);
    const odd = await use(fakeMssql({ noVersion: true }));
    expectDown(await run('mssql', { host: odd.host, port: odd.port }), /is this SQL Server/);
  });
});

describe('redis', () => {
  it('pings, reads INFO and compares a key', async () => {
    const r = await use(fakeRedis({ password: 's3cret', keys: { 'queue:depth': '12', jobs: ['a', 'b', 'c'] } }));
    const base = { host: r.host, port: r.port, password: 's3cret' };
    const o = await run('redis', { ...base, key: 'queue:depth', condition: 'lt', expected: '100' });
    expectUp(o, /^PONG from Redis 7\.2\.4 \(master\) · queue:depth = 12$/);
    expect(transcript(o)).toContain('AUTH ••••••••');
    expect(transcript(o)).not.toContain('s3cret');
    const list = await run('redis', { ...base, key: 'jobs', condition: 'eq', expected: '3' });
    expectUp(list);
    expect(facts(list)['Length of jobs']).toBe('3');
    expectDown(await run('redis', { ...base, key: 'missing' }), /^Key missing does not exist$/);
    expectDown(await run('redis', { ...base, key: 'queue:depth', condition: 'gt', expected: '50' }), /Value "12" is not > "50"/);
  });

  it('reports auth problems, loading servers and broken replicas', async () => {
    const r = await use(fakeRedis({ password: 's3cret' }));
    expectDown(await run('redis', { host: r.host, port: r.port }), /^Authentication required \(set a password\)$/);
    expectDown(await run('redis', { host: r.host, port: r.port, password: 'nope' }), /^Authentication failed: WRONGPASS/);
    const loading = await use(fakeRedis({ loading: true }));
    expectDown(await run('redis', { host: loading.host, port: loading.port }), /still loading/);
    const replica = await use(fakeRedis({ role: 'slave', linkDown: true }));
    expectDown(await run('redis', { host: replica.host, port: replica.port }), /lost its link to the primary/);
  });

  it('runs JSON assertions against the reported facts', async () => {
    const r = await use(fakeRedis());
    const pass = await run('redis', { host: r.host, port: r.port, assertions: [{ source: 'json', property: '$.version', operator: 'eq', target: '7.2.4' }] });
    expectUp(pass);
    expect(pass.details?.assertions?.[0]?.passed).toBe(true);
    const fail = await run('redis', { host: r.host, port: r.port, assertions: [{ source: 'json', property: '$.role', operator: 'eq', target: 'replica' }] });
    expectDown(fail, /^Assertion failed: /);
  });
});

describe('mongodb', () => {
  it('authenticates with SCRAM-SHA-256 and reports the replica set role', async () => {
    const m = await use(fakeMongo({ user: 'ops', password: 'pa55', setName: 'rs0' }));
    const o = await run('mongodb', { host: m.host, port: m.port, username: 'ops', password: 'pa55', requirePrimary: true });
    expectUp(o, /^MongoDB 7\.0\.5 primary of rs0 answered ping$/);
    expect(transcript(o)).not.toContain('pa55');
    expectDown(await run('mongodb', { host: m.host, port: m.port, username: 'ops', password: 'wrong' }), /Authentication failed/);
  });

  it('falls back to SCRAM-SHA-1 and isMaster on older servers', async () => {
    const m = await use(fakeMongo({ user: 'ops', password: 'pa55', mechanisms: ['SCRAM-SHA-1'], noHello: true, version: '4.2.24' }));
    expectUp(await run('mongodb', { host: m.host, port: m.port, username: 'ops', password: 'pa55' }), /^MongoDB 4\.2\.24 /);
  });

  it('requires the primary when asked', async () => {
    const m = await use(fakeMongo({ setName: 'rs0', secondary: true }));
    expectUp(await run('mongodb', { host: m.host, port: m.port }), /secondary of rs0/);
    expectDown(await run('mongodb', { host: m.host, port: m.port, requirePrimary: true }), /^Node is not the primary of rs0/);
  });
});

describe('kafka', () => {
  it('reads cluster metadata and topic health', async () => {
    const k = await use(fakeKafka({ topics: { orders: { partitions: 3 }, payments: { partitions: 6, leaderless: [2, 4] }, audit: { partitions: 2, underReplicated: 1 } } }));
    const brokers = `${k.host}:${k.port}`;
    expectUp(await run('kafka', { brokers }), /^3 broker\(s\), 3 topic\(s\), controller \d+$/);
    expectUp(await run('kafka', { brokers, topic: 'orders' }), /^Topic orders: 3 partition\(s\) with leaders · 3 broker\(s\)$/);
    expectUp(await run('kafka', { brokers, topic: 'audit' }), /1 under-replicated/);
    expectDown(await run('kafka', { brokers, topic: 'payments' }), /^Partition\(s\) 2, 4 of payments have no leader$/);
    expectDown(await run('kafka', { brokers, topic: 'missing' }), /^Topic missing does not exist$/);
  });

  it('authenticates with SASL PLAIN and SCRAM', async () => {
    const plain = await use(fakeKafka({ sasl: { mechanism: 'PLAIN', user: 'svc', password: 'pw' } }));
    expectUp(await run('kafka', { brokers: `${plain.host}:${plain.port}`, sasl: 'plain', username: 'svc', password: 'pw' }));
    expectDown(await run('kafka', { brokers: `${plain.host}:${plain.port}`, sasl: 'plain', username: 'svc', password: 'bad' }), /^SASL authentication failed/);
    expectDown(await run('kafka', { brokers: `${plain.host}:${plain.port}`, sasl: 'scram-sha-512', username: 'svc', password: 'pw' }), /does not enable SCRAM-SHA-512 \(enabled: PLAIN\)/);
    const scram = await use(fakeKafka({ sasl: { mechanism: 'SCRAM-SHA-512', user: 'svc', password: 'pw' } }));
    const o = await run('kafka', { brokers: `${scram.host}:${scram.port}`, sasl: 'scram-sha-512', username: 'svc', password: 'pw', topic: 'orders' });
    expectUp(o, /^Topic orders/);
    expect(transcript(o)).not.toContain('pw\u0000');
  });
});

describe('rabbitmq', () => {
  it('opens the vhost and inspects a queue', async () => {
    const r = await use(fakeRabbit({ queues: { jobs: { messages: 5, consumers: 2 } } }));
    const base = { host: r.host, port: r.port, username: 'guest', password: 'guest' };
    expectUp(await run('rabbitmq', base), /vhost \/ open$/);
    expectUp(await run('rabbitmq', { ...base, queue: 'jobs' }), /^Queue jobs: 5 ready, 2 consumer\(s\)$/);
    expectDown(await run('rabbitmq', { ...base, queue: 'jobs', maxMessages: 3 }), /^Queue jobs has 5 ready messages \(max 3\)$/);
    expectDown(await run('rabbitmq', { ...base, queue: 'nope' }), /^Queue nope does not exist in vhost \/$/);
    expectDown(await run('rabbitmq', { ...base, vhost: 'staging' }), /530 NOT_ALLOWED/);
    expectDown(await run('rabbitmq', { ...base, password: 'wrong' }), /wrong credentials/);
  });
});

describe('mqtt', () => {
  it('connects, round-trips a message and reads retained messages', async () => {
    const m = await use(fakeMqtt({ user: 'iot', password: 'pw', retained: { 'sensors/temp': '21.5C' } }));
    const base = { host: m.host, port: m.port, username: 'iot', password: 'pw' };
    expectUp(await run('mqtt', base), /^Connected as /);
    expectUp(await run('mqtt', { ...base, topic: 'opsvorn/health', publish: 'ping-1' }), /^Round trip through opsvorn\/health completed$/);
    const retained = await run('mqtt', { ...base, topic: 'sensors/#', expect: '21.5' });
    expectUp(retained, /^Message containing "21\.5" received on sensors\/temp$/);
    expect(facts(retained)['Last message']).toBe('sensors/temp: 21.5C');
  });

  it('reports refused logins, ACL denials, wildcard publishes and lost messages', async () => {
    const m = await use(fakeMqtt({ user: 'iot', password: 'pw', deny: ['secret/#'], echo: false }));
    const base = { host: m.host, port: m.port, username: 'iot', password: 'pw' };
    expectDown(await run('mqtt', { ...base, password: 'wrong' }), /^Connection refused: /);
    expectDown(await run('mqtt', { ...base, topic: 'secret/#' }), /^Subscription to secret\/# was refused/);
    expectDown(await run('mqtt', { ...base, topic: 'a/+', publish: 'x' }), /^Cannot publish to a wildcard topic$/);
    expectDown(await run('mqtt', { ...base, topic: 'opsvorn/health', publish: 'ping' }, 600), /did not come back through opsvorn\/health/);
  });
});

describe('smtp, imap and pop3', () => {
  it('speaks SMTP with STARTTLS and AUTH', async () => {
    const s = await use(fakeSmtp({ starttls: true, user: 'mailer', password: 'pw' }));
    const base = { host: s.host, port: s.port, ignoreTls: true };
    const o = await run('smtp', { ...base, username: 'mailer', password: 'pw' });
    expectUp(o, /^220 mail\.test ready over TLS, authenticated$/);
    expect(transcript(o)).not.toMatch(/\bpw\b/);
    expectDown(await run('smtp', { ...base, username: 'mailer', password: 'nope' }), /^Authentication failed: 535/);
    expectDown(await run('smtp', { host: s.host, port: s.port }), /^TLS certificate not trusted: /);
    const plain = await use(fakeSmtp());
    expectDown(await run('smtp', { host: plain.host, port: plain.port }), /^STARTTLS is not offered by the server$/);
    expectUp(await run('smtp', { host: plain.host, port: plain.port, security: 'none' }), /^220 mail\.test ready$/);
  });

  it('handles implicit TLS, refusals and certificate thresholds on SMTP', async () => {
    const s = await use(fakeSmtp({ implicitTls: true }));
    const o = await run('smtp', { host: s.host, port: s.port, security: 'tls', ignoreTls: true, minDaysRemaining: 30 });
    expectUp(o, /ready over TLS/);
    expect(o.details?.cert?.daysRemaining).toBeGreaterThan(150);
    const refused = await use(fakeSmtp({ refuse: true }));
    expectDown(await run('smtp', { host: refused.host, port: refused.port, security: 'none' }), /^Server refused the connection: 554/);
  });

  it('logs in to IMAP and examines a mailbox', async () => {
    const i = await use(fakeImap({ user: 'ana', password: 'pw', mailboxes: { INBOX: 3, Alerts: 0 } }));
    const base = { host: i.host, port: i.port, security: 'none', username: 'ana', password: 'pw' };
    const o = await run('imap', { ...base, mailbox: 'INBOX' });
    expectUp(o, /^IMAP ready, logged in in \d+ms$/);
    expect(facts(o)['INBOX messages']).toBe('3');
    expectDown(await run('imap', { ...base, password: 'nope' }), /^Login failed: NO/);
    expectDown(await run('imap', { ...base, mailbox: 'Missing' }), /^EXAMINE Missing failed/);
    const guarded = await use(fakeImap({ user: 'ana', password: 'pw', loginDisabledPlain: true, starttls: true }));
    expectDown(await run('imap', { host: guarded.host, port: guarded.port, security: 'none', username: 'ana', password: 'pw' }), /disables LOGIN on this connection/);
    expectUp(await run('imap', { host: guarded.host, port: guarded.port, security: 'starttls', ignoreTls: true, username: 'ana', password: 'pw' }), /over TLS, logged in/);
  });

  it('logs in to POP3 and reads the mailbox size', async () => {
    const p = await use(fakePop3({ user: 'ana', password: 'pw', messages: 4, bytes: 8192, stls: true }));
    const base = { host: p.host, port: p.port, username: 'ana', password: 'pw' };
    const o = await run('pop3', { ...base, security: 'none' });
    expectUp(o, /^POP3 ready, logged in in \d+ms$/);
    expect(facts(o).Mailbox).toBe('4 message(s), 8192 bytes');
    expectUp(await run('pop3', { ...base, security: 'starttls', ignoreTls: true }), /over TLS/);
    expectDown(await run('pop3', { ...base, security: 'none', password: 'bad' }), /^Login failed/);
    const plain = await use(fakePop3());
    expectDown(await run('pop3', { host: plain.host, port: plain.port, security: 'starttls' }), /^STLS is not offered by the server$/);
  });
});

describe('ftp', () => {
  it('logs in over plain FTP, explicit and implicit FTPS', async () => {
    const f = await use(fakeFtp({ user: 'deploy', password: 'pw', authTls: true }));
    const o = await run('ftp', { host: f.host, port: f.port, username: 'deploy', password: 'pw' });
    expectUp(o, /^FTP ready, logged in in \d+ms$/);
    expect(facts(o)['Working directory']).toBe('/home/opsvorn');
    expect(transcript(o)).toContain('PASS ••••••••');
    expectUp(await run('ftp', { host: f.host, port: f.port, security: 'explicit', ignoreTls: true, username: 'deploy', password: 'pw' }), /^FTP ready over TLS, logged in/);
    expectDown(await run('ftp', { host: f.host, port: f.port, username: 'deploy', password: 'bad' }), /^Login failed: 530/);
    const implicit = await use(fakeFtp({ implicitTls: true, anonymous: true }));
    expectUp(await run('ftp', { host: implicit.host, port: implicit.port, security: 'implicit', ignoreTls: true, username: 'anonymous' }), /over TLS/);
    const plain = await use(fakeFtp());
    expectDown(await run('ftp', { host: plain.host, port: plain.port, security: 'explicit' }), /^AUTH TLS refused: 530/);
    const busy = await use(fakeFtp({ banner: '421 Too many connections' }));
    expectDown(await run('ftp', { host: busy.host, port: busy.port }), /^Server not ready: 421/);
  });
});

describe('ldap', () => {
  it('binds, reads the root DSE and checks the base DN', async () => {
    const l = await use(fakeLdap({ binds: { 'cn=opsvorn,dc=example,dc=org': 'pw' }, entries: { 'dc=example,dc=org': {}, 'ou=people,dc=example,dc=org': { hidden: true } } }));
    const base = { host: l.host, port: l.port };
    const anon = await run('ldap', { ...base, baseDn: 'dc=example,dc=org' });
    expectUp(anon, /^Bound as anonymous · Opsvorn Fake Directory$/);
    expect(facts(anon).Version).toBe('2.6.7');
    const bound = await run('ldap', { ...base, bindDn: 'cn=opsvorn,dc=example,dc=org', password: 'pw', baseDn: 'ou=people,dc=example,dc=org' });
    expectUp(bound, /^Bound as cn=opsvorn,dc=example,dc=org/);
    expect(transcript(bound)).not.toMatch(/\bpw\b/);
    expectDown(await run('ldap', { ...base, baseDn: 'ou=people,dc=example,dc=org' }), /^Entry ou=people,dc=example,dc=org is not visible to anonymous$/);
    expectDown(await run('ldap', { ...base, baseDn: 'ou=groups,dc=example,dc=org' }), /does not exist \(closest: dc=example,dc=org\)/);
    expectDown(await run('ldap', { ...base, bindDn: 'cn=opsvorn,dc=example,dc=org', password: 'bad' }), /^Bind failed: invalidCredentials/);
    expectDown(await run('ldap', { ...base, bindDn: 'cn=opsvorn,dc=example,dc=org' }), /^A password is required with a bind DN/);
  });

  it('upgrades with StartTLS or speaks LDAPS', async () => {
    const st = await use(fakeLdap({ starttls: true }));
    expectUp(await run('ldap', { host: st.host, port: st.port, security: 'starttls', ignoreTls: true }), /over TLS$/);
    expectDown(await run('ldap', { host: st.host, port: st.port, security: 'starttls' }), /TLS certificate not trusted/);
    const ldaps = await use(fakeLdap({ ldaps: true }));
    expectUp(await run('ldap', { host: ldaps.host, port: ldaps.port, security: 'ldaps', ignoreTls: true }), /over TLS$/);
  });
});

describe('ssh', () => {
  it('completes the key exchange and verifies the host key signature', async () => {
    const s = await use(fakeSsh({ preamble: ['Authorized use only'], kex: ['curve25519-sha256', 'diffie-hellman-group1-sha1'] }));
    const o = await run('ssh', { host: s.host, port: s.port, expectBanner: 'OpenSSH' });
    expectUp(o, /^OpenSSH_9\.6p1 FakeSSH · ssh-ed25519$/);
    expect(facts(o).Fingerprint).toBe(s.fingerprints.ed25519);
    expect(facts(o)['Pre-banner text']).toBe('Authorized use only');
    expect(facts(o)['Weak algorithms offered']).toBe('diffie-hellman-group1-sha1');
    expectDown(await run('ssh', { host: s.host, port: s.port, expectBanner: 'Dropbear' }), /does not contain "Dropbear"/);
  });

  it('pins a fingerprint across several host keys', async () => {
    const s = await use(fakeSsh({ hostKeys: ['ed25519', 'rsa'] }));
    expect(s.fingerprints.rsa).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    const rsa = await run('ssh', { host: s.host, port: s.port, fingerprint: s.fingerprints.rsa });
    expectUp(rsa, /\(pinned key matches\)$/);
    expect(facts(rsa).Fingerprint).toBe(s.fingerprints.rsa);
    const pinned = `SHA256:${'A'.repeat(43)}`;
    expectDown(await run('ssh', { host: s.host, port: s.port, fingerprint: pinned }), new RegExp(`^Host key mismatch: expected ${pinned}, server presented ${s.fingerprints.ed25519.replace(/[+/]/g, '\\$&')} / SHA256:`));
  });

  it('detects forged signatures and disconnects', async () => {
    const forged = await use(fakeSsh({ badSignature: true }));
    expectDown(await run('ssh', { host: forged.host, port: forged.port }), /possible man-in-the-middle/);
    const bye = await use(fakeSsh({ disconnect: 'Too many authentication failures' }));
    expectDown(await run('ssh', { host: bye.host, port: bye.port }), /^Server disconnected: Too many authentication failures$/);
  });
});

describe('docker', () => {
  it('inspects containers over a unix socket and TCP', async () => {
    const d = await use(
      fakeDocker({
        unix: true,
        containers: {
          web: container({ name: 'web', health: 'healthy' }),
          worker: container({ name: 'worker', status: 'exited', exitCode: 137, oomKilled: true }),
          api: container({ name: 'api', health: 'unhealthy', failingStreak: 3, lastOutput: 'curl: (7) Failed to connect' }),
          cron: container({ name: 'cron', status: 'restarting', exitCode: 1, restarts: 14 }),
          paused: container({ name: 'paused', status: 'paused' }),
        },
      }),
    );
    const o = await run('docker', { endpoint: d.endpoint, container: 'web' });
    expectUp(o, /^running, healthy · nginx:1\.27$/);
    expect(d.requests).toContain('GET /containers/web/json');
    expectDown(await run('docker', { endpoint: d.endpoint, container: 'worker' }), /^Container is exited \(exit code 137, OOM killed\)$/);
    expectDown(await run('docker', { endpoint: d.endpoint, container: 'api' }), /^Health check unhealthy \(3 failures in a row\): curl: \(7\) Failed to connect$/);
    expectUp(await run('docker', { endpoint: d.endpoint, container: 'api', requireHealthy: false }), /unhealthy/);
    expectDown(await run('docker', { endpoint: d.endpoint, container: 'cron' }), /^Container is restarting \(exit code 1, 14 restarts\)$/);
    expectDown(await run('docker', { endpoint: d.endpoint, container: 'paused' }), /^Container is paused$/);
    expectDown(await run('docker', { endpoint: d.endpoint, container: 'ghost' }), /^No such container: ghost$/);
    const tcp = await use(fakeDocker({ containers: { web: container() } }));
    expectUp(await run('docker', { endpoint: tcp.endpoint, container: 'web' }), /^running · nginx:1\.27$/);
    const broken = await use(fakeDocker({ containers: {}, status: 500 }));
    expectDown(await run('docker', { endpoint: broken.endpoint, container: 'web' }), /^Docker API returned 500: client version 1\.99 is too new$/);
  });
});

describe('websocket', () => {
  it('upgrades, sends a message and waits for the expected reply', async () => {
    const ws = await use(fakeWebSocket({ subprotocols: ['v2.opsvorn'], ping: true, fragment: true }));
    const o = await run('websocket', { url: ws.url, send: 'hello', expect: 'echo: hello', subprotocol: 'v2.opsvorn', headers: { 'x-team': 'checks' } });
    expectUp(o, /^Upgraded and received "echo: hello" in \d+ms$/);
    expect(facts(o).Subprotocol).toBe('v2.opsvorn');
    expect(ws.messages).toContain('hello');
    await vi.waitFor(() => expect(ws.pongs).toBeGreaterThanOrEqual(1));
    expect(ws.requests[0]?.headers['x-team']).toBe('checks');
    expectDown(await run('websocket', { url: ws.url, subprotocol: 'v1.opsvorn' }), /^Server did not accept subprotocol "v1\.opsvorn"$/);
  });

  it('reports refused upgrades, bad handshakes, early closes and silence', async () => {
    const refused = await use(fakeWebSocket({ refuse: 403 }));
    expectDown(await run('websocket', { url: refused.url }), /^Upgrade refused: HTTP\/1\.1 403 Forbidden$/);
    const bad = await use(fakeWebSocket({ badAccept: true }));
    expectDown(await run('websocket', { url: bad.url }), /^Invalid Sec-WebSocket-Accept in the handshake$/);
    const closing = await use(fakeWebSocket({ greet: 'maintenance', closeCode: 1001 }));
    expectDown(await run('websocket', { url: closing.url, expect: 'ready' }), /^Server closed the socket \(1001.*\) before "ready" arrived$/);
    const silent = await use(fakeWebSocket({ silent: true }));
    expectDown(await run('websocket', { url: silent.url, send: 'hi', expect: 'echo' }, 500), /^Timeout after 500ms$/);
    expectDown(await run('websocket', { url: 'http://127.0.0.1:1/' }), /^URL must start with ws:\/\/ or wss:\/\/$/);
  });

  it('applies TLS trust and certificate thresholds on wss://', async () => {
    const short = await use(fakeWebSocket({ tls: pki().short, greet: 'hi' }));
    expectDown(await run('websocket', { url: short.url }), /^TLS certificate not trusted/);
    expectUp(await run('websocket', { url: short.url, ignoreTls: true, expect: 'hi' }));
    expectDown(await run('websocket', { url: short.url, ignoreTls: true, minDaysRemaining: 7 }), /^Certificate expires in 1 day\(s\) \(threshold 7\)$/);
    const expired = await use(fakeWebSocket({ tls: pki().expired }));
    expectDown(await run('websocket', { url: expired.url, ignoreTls: true, minDaysRemaining: 7 }), /^Certificate expired \d day\(s\) ago$/);
  });
});

describe('grpc', () => {
  it('calls grpc.health.v1.Health/Check over h2c', async () => {
    const g = await use(fakeGrpc());
    const base = { host: g.host, port: g.port };
    const o = await run('grpc', base);
    expectUp(o, /^SERVING in \d+ms$/);
    expect(facts(o).Protocol).toBe('h2c (prior knowledge)');
    expectUp(await run('grpc', { ...base, service: 'opsvorn.Orders' }), /^SERVING \(opsvorn\.Orders\)/);
    expectDown(await run('grpc', { ...base, service: 'opsvorn.Billing' }), /^Health status NOT_SERVING for opsvorn\.Billing$/);
    expectDown(await run('grpc', { ...base, service: 'opsvorn.Nope' }), /^NOT_FOUND: unknown service "opsvorn\.Nope"$/);
    expect(g.requests.map((r) => r.service)).toEqual(['', 'opsvorn.Orders', 'opsvorn.Billing', 'opsvorn.Nope']);
  });

  it('sends metadata, uses TLS and explains non-gRPC answers', async () => {
    const g = await use(fakeGrpc({ token: 't0ken', tls: pki().server }));
    const base = { host: g.host, port: g.port, tls: true, ignoreTls: true };
    expectDown(await run('grpc', base), /^gRPC error UNAUTHENTICATED: missing or invalid bearer token$/);
    const o = await run('grpc', { ...base, metadata: { authorization: 'Bearer t0ken' } });
    expectUp(o);
    expect(facts(o).Protocol).toBe('h2 (TLS)');
    const none = await use(fakeGrpc({ unimplemented: true }));
    expectDown(await run('grpc', { host: none.host, port: none.port }), /^UNIMPLEMENTED: the server does not expose grpc\.health\.v1\.Health$/);
    const web = await use(fakeGrpc({ httpStatus: 404 }));
    expectDown(await run('grpc', { host: web.host, port: web.port }), /^HTTP 404 from \/grpc\.health\.v1\.Health\/Check \(is this a gRPC server\?\)$/);
  });
});

describe('udp, ntp, snmp and radius', () => {
  it('sends a datagram and matches the reply', async () => {
    const echo = await use(fakeUdpEcho());
    const o = await run('udp', { host: echo.host, port: echo.port, payload: 'status', expect: 'echo: status' });
    expectUp(o, /^Reply of 12 byte\(s\) in \d+ms$/);
    expect(echo.received.map((b) => b.toString())).toEqual(['status']);
    expectUp(await run('udp', { host: echo.host, port: echo.port, payload: 'ff 00 0a', payloadFormat: 'hex', expect: 'ff000a' }));
    expectDown(await run('udp', { host: echo.host, port: echo.port, payload: 'zz', payloadFormat: 'hex' }), /^Payload is not valid hex$/);
    expectDown(await run('udp', { host: echo.host, port: echo.port, payload: 'x', expect: 'nope' }), /^Reply does not contain "nope"$/);
    const silent = await use(fakeUdpEcho({ silent: true }));
    expectDown(await run('udp', { host: silent.host, port: silent.port, payload: 'x' }, 400), /^No reply within 400ms$/);
    expectUp(await run('udp', { host: silent.host, port: silent.port, payload: 'x', expectReply: false }, 400), /no ICMP port unreachable/);
    expectDown(await run('udp', { host: '127.0.0.1', port: await closedUdpPort(), payload: 'x' }, 600), /Port unreachable \(ICMP\)|No reply within/);
  });

  it('measures NTP offset and stratum', async () => {
    const good = await use(fakeNtp({ offsetMs: 12 }));
    const o = await run('ntp', { host: good.host, port: good.port });
    expectUp(o, /^Offset \+\d+\.\dms, stratum 2$/);
    expect(Math.abs(Number(o.message.slice(8, o.message.indexOf('ms'))) - 12)).toBeLessThan(5);
    const skewed = await use(fakeNtp({ offsetMs: -900 }));
    expectDown(await run('ntp', { host: skewed.host, port: skewed.port }), /^Clock offset -\d+\.\dms exceeds ±500ms$/);
    const kiss = await use(fakeNtp({ kiss: 'RATE' }));
    expectDown(await run('ntp', { host: kiss.host, port: kiss.port }), /^Kiss-of-death from server: RATE$/);
    const unsynced = await use(fakeNtp({ leap: 3 }));
    expectDown(await run('ntp', { host: unsynced.host, port: unsynced.port }), /leap indicator 3/);
    const far = await use(fakeNtp({ stratum: 9 }));
    expectDown(await run('ntp', { host: far.host, port: far.port, maxStratum: 4 }), /^Stratum 9 exceeds 4$/);
  });

  it('reads SNMP values with v2c and v1', async () => {
    const s = await use(fakeSnmp({ community: 'n0c' }));
    const base = { host: s.host, port: s.port, community: 'n0c' };
    expectUp(await run('snmp', { ...base, oid: SNMP_SYS_NAME, condition: 'eq', expected: 'core-sw-01' }), /^1\.3\.6\.1\.2\.1\.1\.5\.0 = core-sw-01$/);
    expectUp(await run('snmp', { ...base, oid: SNMP_SYS_NAME, version: '1' }), /core-sw-01$/);
    expectUp(await run('snmp', { ...base, oid: SNMP_SYS_UPTIME }), /^1\.3\.6\.1\.2\.1\.1\.3\.0 = /);
    expectDown(await run('snmp', { ...base, oid: SNMP_SYS_NAME, condition: 'eq', expected: 'core-sw-02' }), /^Value "core-sw-01" is not equal to "core-sw-02"$/);
    expectDown(await run('snmp', { ...base, oid: '1.3.6.1.4.1.99999.1.0' }), /noSuch/i);
    expectDown(await run('snmp', { ...base, community: 'public', oid: SNMP_SYS_NAME }, 500), /^No SNMP reply within 500ms \(wrong community string/);
    expect(transcript(await run('snmp', { ...base, oid: SNMP_SYS_NAME }))).not.toContain('n0c');
  });

  it('authenticates against RADIUS with Message-Authenticator', async () => {
    const r = await use(fakeRadius());
    const base = { host: r.host, port: r.port, secret: 'testing123', username: 'alice' };
    expectUp(await run('radius', { ...base, password: 'wonderland', nasIdentifier: 'opsvorn-probe', calledStationId: 'ap-1' }), /^Access-Accept in \d+ms$/);
    expect(r.requests[0]).toMatchObject({ user: 'alice', password: 'wonderland', nasIdentifier: 'opsvorn-probe', calledStationId: 'ap-1', verified: true });
    expectDown(await run('radius', { ...base, password: 'nope' }), /^Access-Reject/);
    expectDown(await run('radius', { ...base, password: 'wonderland', secret: 'wrong' }, 500), /^No RADIUS reply within 500ms/);
    expect(r.dropped).toBeGreaterThanOrEqual(1);
    const lax = await use(fakeRadius({ verifyRequests: false }));
    expectDown(await run('radius', { host: lax.host, port: lax.port, secret: 'wrong', username: 'alice', password: 'wonderland' }), /^Reply authenticator mismatch: the shared secret is wrong$/);
    const corrupt = await use(fakeRadius({ corruptMessageAuthenticator: true }));
    expectDown(await run('radius', { host: corrupt.host, port: corrupt.port, secret: 'testing123', username: 'alice', password: 'wonderland' }), /^Message-Authenticator mismatch in the reply$/);
    const mfa = await use(fakeRadius({ challenge: true, replyMessage: 'Enter OTP' }));
    expectDown(await run('radius', { host: mfa.host, port: mfa.port, secret: 'testing123', username: 'alice', password: 'wonderland' }), /^Access-Challenge/);
  });
});

describe('game servers', () => {
  it('queries Steam A2S_INFO with and without a challenge', async () => {
    const s = await use(fakeSteam());
    expectUp(await run('steam', { host: s.host, port: s.port }), /^Opsvorn Test Server · de_dust2 · 12\/24 players$/);
    const c = await use(fakeSteam({ challenge: true, players: 3 }));
    expectUp(await run('steam', { host: c.host, port: c.port }), /3\/24 players$/);
    expectDown(await run('steam', { host: c.host, port: c.port, minPlayers: 5 }), /^3 player\(s\) online, fewer than the minimum of 5$/);
    const old = await use(fakeSteam({ goldSource: true }));
    expectDown(await run('steam', { host: old.host, port: old.port }), /obsolete GoldSource format/);
  });

  it('pings Minecraft Java and Bedrock servers', async () => {
    const java = await use(fakeMinecraftJava());
    const o = await run('minecraft', { host: java.host, port: java.port });
    expectUp(o, /^Opsvorn test realm · 1\.21\.1 · 7\/20 players$/);
    expect(facts(o)['Online now']).toBe('alex, steve');
    expect(facts(o)['Ping (ms)']).toMatch(/^\d+$/);
    const quiet = await use(fakeMinecraftJava({ noPong: true, online: 0, max: 50 }));
    expectUp(await run('minecraft', { host: quiet.host, port: quiet.port }), /0\/50 players$/);
    const junk = await use(fakeMinecraftJava({ raw: 'not json' }));
    expectDown(await run('minecraft', { host: junk.host, port: junk.port }), /^The status response is not valid JSON$/);
    const bedrock = await use(fakeBedrock());
    expectUp(await run('minecraft', { host: bedrock.host, port: bedrock.port, edition: 'bedrock' }), /^Opsvorn Bedrock · 1\.21\.2 · 3\/10 players$/);
    expectDown(await run('minecraft', { host: bedrock.host, port: bedrock.port, edition: 'bedrock', minPlayers: 4 }), /fewer than the minimum of 4/);
  });
});
