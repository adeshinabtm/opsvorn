// The poller's credential chain: environment, shared files (profiles, source_profile and
// credential_source roles), web identity (EKS IRSA), ECS/EKS container credentials and EC2 IMDSv2,
// plus sts:AssumeRole with an external id. Files and HTTP endpoints are injected.
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assumeRole,
  AwsCredentialsError,
  cachedProvider,
  type CredentialEnv,
  fromContainer,
  fromEnv,
  fromImds,
  fromProfile,
  fromWebIdentity,
  parseIni,
  resetServerCredentials,
  resolveDefaultChain,
  serverCredentials,
  staticCredentials,
} from '../src/telemetry/aws/credentials';
import type { AwsCredentials } from '../src/telemetry/aws/sigv4';

const HOME = '/home/opsvorn';
const EXPIRES = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');

interface Call {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}
type Route = (c: Call) => Response | Promise<Response>;

/** A CredentialEnv whose files and HTTP endpoints are in-memory maps; records every request. */
function credEnv(opts: { env?: Record<string, string>; files?: Record<string, string>; routes?: Record<string, Route> } = {}) {
  const calls: Call[] = [];
  const e: CredentialEnv = {
    env: opts.env ?? {},
    homeDir: HOME,
    readFile: async (path) => {
      const text = opts.files?.[path];
      if (text === undefined) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT' });
      return text;
    },
    fetch: async (url, init) => {
      const call: Call = { method: init.method ?? 'GET', url, headers: new Headers(init.headers as HeadersInit), body: typeof init.body === 'string' ? init.body : '' };
      calls.push(call);
      const route = opts.routes?.[`${call.method} ${url}`];
      if (!route) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      return route(call);
    },
  };
  return { e, calls };
}

const xml = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/xml' } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const stsCredentials = (action: string, key: string) =>
  xml(`<${action}Response xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <${action}Result>
    <AssumedRoleUser><Arn>arn:aws:sts::111122223333:assumed-role/opsvorn-polling/opsvorn</Arn><AssumedRoleId>AROA3XFRBF535PLBIFPI4:opsvorn</AssumedRoleId></AssumedRoleUser>
    <Credentials>
      <AccessKeyId>${key}</AccessKeyId>
      <SecretAccessKey>wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY</SecretAccessKey>
      <SessionToken>FwoGZXIvYXdzEBYaDHqa0AP</SessionToken>
      <Expiration>${EXPIRES}</Expiration>
    </Credentials>
    <PackedPolicySize>6</PackedPolicySize>
  </${action}Result>
  <ResponseMetadata><RequestId>c6104cbe-af31-11e0-8154-cbc7ccf896c7</RequestId></ResponseMetadata>
</${action}Response>`);

const form = (body: string) => Object.fromEntries(new URLSearchParams(body));
const SIGV4 = (key: string, region: string, service: string) => new RegExp(`^AWS4-HMAC-SHA256 Credential=${key}/\\d{8}/${region}/${service}/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$`);

afterEach(() => resetServerCredentials());

describe('environment variables', () => {
  it('reads keys, session token and expiration', () => {
    const { e } = credEnv({ env: { AWS_ACCESS_KEY_ID: 'AKIAENV', AWS_SECRET_ACCESS_KEY: 'secret', AWS_SESSION_TOKEN: 'token', AWS_CREDENTIAL_EXPIRATION: EXPIRES } });
    expect(fromEnv(e)).toEqual({ accessKeyId: 'AKIAENV', secretAccessKey: 'secret', sessionToken: 'token', expiresAt: Date.parse(EXPIRES), source: 'environment variables' });
    expect(fromEnv(credEnv({ env: { AWS_ACCESS_KEY_ID: 'AKIAENV', AWS_SECRET_ACCESS_KEY: ' ' } }).e)).toBeNull();
  });
});

describe('shared credentials and config files', () => {
  const credentials = `# comment
[default]
aws_access_key_id = AKIADEFAULT
aws_secret_access_key = default-secret

[prod]
aws_access_key_id=AKIAPROD ; trailing comment
aws_secret_access_key=prod-secret
aws_session_token = prod-token
`;
  const config = `[default]
region = eu-west-1
s3 =
  max_concurrent_requests = 20

[profile cross]
role_arn = arn:aws:iam::444455556666:role/opsvorn-polling
source_profile = prod
external_id = opsvorn-ext-1
role_session_name = opsvorn poller
region = eu-west-1

[profile from-env]
role_arn = arn:aws:iam::444455556666:role/opsvorn-polling
credential_source = Environment

[profile irsa]
role_arn = arn:aws:iam::444455556666:role/irsa
web_identity_token_file = /var/run/secrets/token

[profile dangling]
role_arn = arn:aws:iam::444455556666:role/opsvorn-polling
source_profile = nowhere
`;
  const files = { [join(HOME, '.aws', 'credentials')]: credentials, [join(HOME, '.aws', 'config')]: config, '/var/run/secrets/token': 'eyJhbGciOiJSUzI1NiJ9.e30.sig\n' };

  it('parses INI sections, comments and nested settings', () => {
    const ini = parseIni(config);
    expect(ini.get('default')).toEqual({ region: 'eu-west-1', s3: '' });
    expect(ini.get('profile cross')).toMatchObject({ role_session_name: 'opsvorn poller', external_id: 'opsvorn-ext-1' });
    expect(parseIni(credentials).get('prod')).toEqual({ aws_access_key_id: 'AKIAPROD', aws_secret_access_key: 'prod-secret', aws_session_token: 'prod-token' });
  });

  it('resolves static profiles (AWS_PROFILE, default, custom file paths)', async () => {
    expect(await resolveDefaultChain(credEnv({ files }).e)).toMatchObject({ accessKeyId: 'AKIADEFAULT', source: 'profile default' });
    expect(await resolveDefaultChain(credEnv({ files, env: { AWS_PROFILE: 'prod' } }).e)).toMatchObject({ accessKeyId: 'AKIAPROD', sessionToken: 'prod-token', source: 'profile prod' });
    const custom = credEnv({ env: { AWS_SHARED_CREDENTIALS_FILE: '/etc/opsvorn/aws-credentials' }, files: { '/etc/opsvorn/aws-credentials': '[default]\naws_access_key_id=AKIACUSTOM\naws_secret_access_key=s\n' } });
    expect(await resolveDefaultChain(custom.e)).toMatchObject({ accessKeyId: 'AKIACUSTOM' });
    await expect(resolveDefaultChain(credEnv({ files, env: { AWS_PROFILE: 'missing' } }).e)).rejects.toThrow('AWS_PROFILE is "missing"');
  });

  it('assumes role_arn profiles from source_profile with the external id', async () => {
    const { e, calls } = credEnv({ files, routes: { 'POST https://sts.eu-west-1.amazonaws.com/': () => stsCredentials('AssumeRole', 'ASIACROSS') } });
    const creds = await fromProfile(e, 'cross');
    expect(creds).toMatchObject({ accessKeyId: 'ASIACROSS', sessionToken: 'FwoGZXIvYXdzEBYaDHqa0AP', expiresAt: Date.parse(EXPIRES), source: 'role arn:aws:iam::444455556666:role/opsvorn-polling' });
    expect(calls).toHaveLength(1);
    expect(form(calls[0]!.body)).toEqual({ Action: 'AssumeRole', Version: '2011-06-15', RoleArn: 'arn:aws:iam::444455556666:role/opsvorn-polling', RoleSessionName: 'opsvorn-poller', DurationSeconds: '3600', ExternalId: 'opsvorn-ext-1' });
    expect(calls[0]!.headers.get('authorization')).toMatch(SIGV4('AKIAPROD', 'eu-west-1', 'sts'));
    expect(calls[0]!.headers.get('x-amz-security-token')).toBe('prod-token');

    const fromEnvRole = credEnv({ files, env: { AWS_ACCESS_KEY_ID: 'AKIAENV', AWS_SECRET_ACCESS_KEY: 'env-secret' }, routes: { 'POST https://sts.us-east-1.amazonaws.com/': () => stsCredentials('AssumeRole', 'ASIAENVROLE') } });
    expect(await fromProfile(fromEnvRole.e, 'from-env')).toMatchObject({ accessKeyId: 'ASIAENVROLE' });
    expect(fromEnvRole.calls[0]!.headers.get('authorization')).toMatch(SIGV4('AKIAENV', 'us-east-1', 'sts'));

    await expect(fromProfile(credEnv({ files }).e, 'dangling')).rejects.toThrow('source_profile "nowhere" was not found');
    await expect(fromProfile(credEnv({ files }).e, 'from-env')).rejects.toThrow('credential_source Environment returned no credentials');
    expect(await fromProfile(credEnv({ files }).e, 'nope')).toBeNull();
  });

  it('reports AssumeRole failures with the AWS error code', async () => {
    const denied = () => xml('<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>User: arn:aws:iam::111122223333:user/prod is not authorized to perform: sts:AssumeRole</Message></Error><RequestId>1</RequestId></ErrorResponse>', 403);
    const { e } = credEnv({ files, routes: { 'POST https://sts.eu-west-1.amazonaws.com/': denied } });
    await expect(fromProfile(e, 'cross')).rejects.toThrow(/AssumeRole: AccessDenied: User: .* is not authorized/);
  });
});

describe('web identity (EKS IRSA)', () => {
  it('calls AssumeRoleWithWebIdentity unsigned with the token file', async () => {
    const env = { AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/secrets/eks.amazonaws.com/serviceaccount/token', AWS_ROLE_ARN: 'arn:aws:iam::111122223333:role/opsvorn-irsa', AWS_REGION: 'us-west-2' };
    const { e, calls } = credEnv({ env, files: { [env.AWS_WEB_IDENTITY_TOKEN_FILE]: 'eyJhbGciOiJSUzI1NiJ9.payload.sig\n' }, routes: { 'POST https://sts.us-west-2.amazonaws.com/': () => stsCredentials('AssumeRoleWithWebIdentity', 'ASIAIRSA') } });
    expect(await resolveDefaultChain(e)).toMatchObject({ accessKeyId: 'ASIAIRSA', source: 'web identity arn:aws:iam::111122223333:role/opsvorn-irsa' });
    expect(calls[0]!.headers.get('authorization')).toBeNull();
    expect(form(calls[0]!.body)).toEqual({ Action: 'AssumeRoleWithWebIdentity', Version: '2011-06-15', RoleArn: env.AWS_ROLE_ARN, RoleSessionName: 'opsvorn', WebIdentityToken: 'eyJhbGciOiJSUzI1NiJ9.payload.sig' });
  });

  it('explains a missing token file and rejected tokens', async () => {
    const env = { AWS_WEB_IDENTITY_TOKEN_FILE: '/missing/token', AWS_ROLE_ARN: 'arn:aws:iam::111122223333:role/opsvorn-irsa' };
    await expect(fromWebIdentity(credEnv({ env }).e)).rejects.toThrow('Cannot read the web identity token file /missing/token');
    const expired = () => xml('<ErrorResponse><Error><Type>Sender</Type><Code>ExpiredTokenException</Code><Message>Token expired: current date/time 1 must be before the expiration date/time 0</Message></Error></ErrorResponse>', 400);
    const { e } = credEnv({ env: { ...env, AWS_WEB_IDENTITY_TOKEN_FILE: '/t' }, files: { '/t': 'tok' }, routes: { 'POST https://sts.us-east-1.amazonaws.com/': expired } });
    await expect(fromWebIdentity(e)).rejects.toThrow('AssumeRoleWithWebIdentity for arn:aws:iam::111122223333:role/opsvorn-irsa failed: ExpiredTokenException: Token expired');
  });
});

describe('container credentials (ECS task role, EKS Pod Identity)', () => {
  const body = { AccessKeyId: 'ASIATASK', SecretAccessKey: 'task-secret', Token: 'task-token', Expiration: EXPIRES, RoleArn: 'arn:aws:iam::111122223333:role/task' };

  it('reads the ECS relative URI', async () => {
    const { e, calls } = credEnv({ env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/6a1b' }, routes: { 'GET http://169.254.170.2/v2/credentials/6a1b': () => json(body) } });
    expect(await resolveDefaultChain(e)).toEqual({ accessKeyId: 'ASIATASK', secretAccessKey: 'task-secret', sessionToken: 'task-token', expiresAt: Date.parse(EXPIRES), source: 'container credentials' });
    expect(calls[0]!.headers.get('authorization')).toBeNull();
  });

  it('sends the authorization token file for a full URI and refuses other hosts', async () => {
    const env = { AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.23/v1/credentials', AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: '/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token' };
    const { e, calls } = credEnv({ env, files: { [env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE]: 'pod-identity-token\n' }, routes: { 'GET http://169.254.170.23/v1/credentials': () => json(body) } });
    expect(await fromContainer(e)).toMatchObject({ accessKeyId: 'ASIATASK' });
    expect(calls[0]!.headers.get('authorization')).toBe('pod-identity-token');

    await expect(fromContainer(credEnv({ env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.169.254.evil.com/creds' } }).e)).rejects.toThrow('must be https or a loopback/ECS agent address');
    const failing = credEnv({ env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/x' }, routes: { 'GET http://169.254.170.2/v2/credentials/x': () => json({ code: 'InvalidToken', Message: 'bad' }, 400) } });
    await expect(fromContainer(failing.e)).rejects.toThrow('answered HTTP 400');
  });
});

describe('EC2 instance metadata (IMDSv2)', () => {
  const routes = (role = 'opsvorn-instance-role'): Record<string, Route> => ({
    'PUT http://169.254.169.254/latest/api/token': (c) => (c.headers.get('x-aws-ec2-metadata-token-ttl-seconds') === '21600' ? new Response('AQAEAFake-token==') : new Response('', { status: 400 })),
    'GET http://169.254.169.254/latest/meta-data/iam/security-credentials/': (c) => (c.headers.get('x-aws-ec2-metadata-token') === 'AQAEAFake-token==' ? new Response(`${role}\n`) : new Response('', { status: 401 })),
    [`GET http://169.254.169.254/latest/meta-data/iam/security-credentials/${role}`]: () =>
      json({ Code: 'Success', LastUpdated: '2024-10-27T19:00:00Z', Type: 'AWS-HMAC', AccessKeyId: 'ASIAIMDS', SecretAccessKey: 'imds-secret', Token: 'imds-token', Expiration: EXPIRES }),
  });

  it('gets a session token, the role name and its credentials', async () => {
    const { e, calls } = credEnv({ routes: routes() });
    expect(await resolveDefaultChain(e)).toEqual({ accessKeyId: 'ASIAIMDS', secretAccessKey: 'imds-secret', sessionToken: 'imds-token', expiresAt: Date.parse(EXPIRES), source: 'instance profile opsvorn-instance-role' });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'PUT /latest/api/token',
      'GET /latest/meta-data/iam/security-credentials/',
      'GET /latest/meta-data/iam/security-credentials/opsvorn-instance-role',
    ]);
  });

  it('honours the endpoint override, the disable switch and refuses IMDSv1-only instances', async () => {
    const custom = credEnv({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: 'http://127.0.0.1:1338/' }, routes: Object.fromEntries(Object.entries(routes()).map(([k, v]) => [k.replace('http://169.254.169.254', 'http://127.0.0.1:1338'), v])) });
    expect(await fromImds(custom.e)).toMatchObject({ accessKeyId: 'ASIAIMDS' });

    const disabled = credEnv({ env: { AWS_EC2_METADATA_DISABLED: 'true' }, routes: routes() });
    expect(await fromImds(disabled.e)).toBeNull();
    expect(disabled.calls).toHaveLength(0);

    const v1only = credEnv({ routes: { 'PUT http://169.254.169.254/latest/api/token': () => new Response('', { status: 403 }) } });
    await expect(fromImds(v1only.e)).rejects.toThrow('Opsvorn only uses IMDSv2');

    const noRole = credEnv({ routes: { ...routes(), 'GET http://169.254.169.254/latest/meta-data/iam/security-credentials/': () => new Response('', { status: 404 }) } });
    await expect(fromImds(noRole.e)).rejects.toThrow('no instance profile');
  });
});

describe('the default chain', () => {
  it('prefers environment over files over web identity over containers over IMDS', async () => {
    const files = { [join(HOME, '.aws', 'credentials')]: '[default]\naws_access_key_id=AKIAFILE\naws_secret_access_key=s\n' };
    const env = { AWS_ACCESS_KEY_ID: 'AKIAENV', AWS_SECRET_ACCESS_KEY: 's', AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/creds' };
    expect((await resolveDefaultChain(credEnv({ env, files }).e)).accessKeyId).toBe('AKIAENV');
    expect((await resolveDefaultChain(credEnv({ env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/creds' }, files }).e)).accessKeyId).toBe('AKIAFILE');
  });

  it('explains where to put credentials when none are found', async () => {
    const { e, calls } = credEnv();
    await expect(resolveDefaultChain(e)).rejects.toThrow(AwsCredentialsError);
    await expect(resolveDefaultChain(e)).rejects.toThrow(/No AWS credentials found.*instance profile/);
    expect(calls[0]!.url).toBe('http://169.254.169.254/latest/api/token');
  });

  it('caches server credentials per profile until reset', async () => {
    const files = { [join(HOME, '.aws', 'credentials')]: '[default]\naws_access_key_id=AKIAONE\naws_secret_access_key=s\n[ops]\naws_access_key_id=AKIAOPS\naws_secret_access_key=s\n' };
    const { e } = credEnv({ files });
    expect((await serverCredentials(null, e)()).accessKeyId).toBe('AKIAONE');
    expect((await serverCredentials('ops', e)()).accessKeyId).toBe('AKIAOPS');
    files[join(HOME, '.aws', 'credentials')] = '[default]\naws_access_key_id=AKIATWO\naws_secret_access_key=s\n';
    expect((await serverCredentials(null, e)()).accessKeyId).toBe('AKIAONE');
    resetServerCredentials();
    expect((await serverCredentials(null, e)()).accessKeyId).toBe('AKIATWO');
    await expect(serverCredentials('gone', e)()).rejects.toThrow('Profile "gone" is not in the Opsvorn server');
  });
});

describe('cached providers and AssumeRole', () => {
  it('refreshes temporary credentials five minutes before they expire and shares one refresh', async () => {
    let now = 1_000_000;
    let n = 0;
    let fail = false;
    const provider = cachedProvider(async (): Promise<AwsCredentials> => {
      n++;
      if (fail) throw new Error('sts down');
      return { accessKeyId: `ASIA${n}`, secretAccessKey: 's', sessionToken: 't', expiresAt: now + 3600_000, source: 'test' };
    }, () => now);
    const [a, b] = await Promise.all([provider(), provider()]);
    expect([a.accessKeyId, b.accessKeyId, n]).toEqual(['ASIA1', 'ASIA1', 1]);
    now += 54 * 60_000;
    expect((await provider()).accessKeyId).toBe('ASIA1');
    now += 2 * 60_000;
    expect((await provider()).accessKeyId).toBe('ASIA2');
    // A failed refresh keeps using credentials that are still valid.
    now += 56 * 60_000;
    fail = true;
    expect((await provider()).accessKeyId).toBe('ASIA2');
    now += 10 * 60_000;
    await expect(provider()).rejects.toThrow('sts down');
  });

  it('signs AssumeRole with the base credentials and a custom STS endpoint', async () => {
    const { e, calls } = credEnv({ routes: { 'POST http://127.0.0.1:4566/': () => stsCredentials('AssumeRole', 'ASIALOCAL') } });
    const creds = await assumeRole(e, staticCredentials('AKIABASE', 'base-secret'), { roleArn: 'arn:aws:iam::111122223333:role/x', region: 'ap-southeast-2', endpointUrl: 'http://127.0.0.1:4566', sessionName: 'opsvorn/acct 1', durationSeconds: 900 });
    expect(creds.accessKeyId).toBe('ASIALOCAL');
    expect(form(calls[0]!.body)).toMatchObject({ RoleSessionName: 'opsvorn-acct-1', DurationSeconds: '900' });
    expect(form(calls[0]!.body)).not.toHaveProperty('ExternalId');
    expect(calls[0]!.headers.get('authorization')).toMatch(SIGV4('AKIABASE', 'ap-southeast-2', 'sts'));
    expect(calls[0]!.headers.get('x-amz-security-token')).toBeNull();
  });
});
