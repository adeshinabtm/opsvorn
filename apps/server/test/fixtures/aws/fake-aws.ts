// A fake AWS for tests and the dev script. It answers the calls the Opsvorn poller makes, in the
// formats of the real services, and checks their SigV4 signatures:
//   STS          GetCallerIdentity, AssumeRole (external id, temporary credentials)
//   CloudWatch   ListMetrics, GetMetricData (query protocol, NextToken pages)
//   EC2          DescribeInstances (filters, pages)
//   Tagging      GetResources (JSON 1.1)
// Use it with setAwsDeps({ fetch: fake.fetch }) or new AwsClient({ fetch: fake.fetch, … }), or
// serve it over HTTP with serveFakeAws() and point an account's endpointUrl at it.
// Not imported by the server; nothing here needs vitest.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FetchLike } from '../../../src/telemetry/aws/client';
import { signRequest } from '../../../src/telemetry/aws/sigv4';

export interface FakeDatapoint {
  count: number;
  sum: number;
  min: number;
  max: number;
}

export type FakeSeries = (periodStart: number, periodSeconds: number) => FakeDatapoint | null;

export interface FakeMetric {
  namespace: string;
  metricName: string;
  dimensions?: Record<string, string>;
  /** The datapoint of each period (default: a gentle deterministic wave). */
  value?: FakeSeries;
  /** GetMetricData answers this status for the metric instead of data. */
  status?: 'Forbidden' | 'InternalError';
}

export interface FakeInstance {
  id: string;
  type?: string;
  az?: string;
  state?: 'pending' | 'running' | 'stopping' | 'stopped' | 'terminated';
  tags?: Record<string, string>;
  architecture?: 'x86_64' | 'arm64' | 'i386';
  privateIp?: string;
  publicIp?: string;
  launchTime?: string;
  platform?: 'windows';
  platformDetails?: string;
  imageId?: string;
  coreCount?: number;
  threadsPerCore?: number;
}

export interface FakeRegion {
  metrics?: FakeMetric[];
  instances?: FakeInstance[];
  /** Tagged resources for GetResources: ARN → tags. */
  resources?: Record<string, Record<string, string>>;
}

export interface FakeRole {
  /** The sts:ExternalId the trust policy requires. */
  externalId?: string;
  /** Caller ARNs the trust policy allows (default: everyone). */
  trusted?: string[];
}

export interface FakeAwsOptions {
  /** The AWS account of the access keys (default 111122223333). */
  account?: string;
  /** IAM user access keys: access key id → secret access key. */
  keys?: Record<string, string>;
  /** IAM user name per access key id (default "opsvorn"). */
  users?: Record<string, string>;
  /** Roles that can be assumed, by ARN (the account is the ARN's). */
  roles?: Record<string, FakeRole>;
  /** Data of every account by region. */
  regions?: Record<string, FakeRegion>;
  /** Data of one account by region (wins over `regions` for callers in that account). */
  accounts?: Record<string, Record<string, FakeRegion>>;
  /** IAM actions ("ec2:DescribeInstances") the callers are not allowed to call. */
  deny?: Iterable<string>;
  /** ListMetrics results per page (AWS: 500). */
  listPageSize?: number;
  /** GetMetricData datapoints per page (AWS: 100,800). */
  dataPageSize?: number;
  /** DescribeInstances instances per page (AWS: MaxResults, up to 1,000). */
  ec2PageSize?: number;
  /** AWS's clock (default Date.now); requests signed more than 15 minutes off are refused. */
  now?: () => number;
}

export interface FakeCall {
  service: string;
  action: string;
  /** "cloudwatch:GetMetricData" */
  iamAction: string;
  region: string;
  accessKeyId: string;
  /** Query protocol parameters (form fields). */
  params: Record<string, string>;
  /** JSON protocol payload. */
  payload?: Record<string, unknown>;
  status: number;
}

const API_NS: Record<string, string> = {
  sts: 'https://sts.amazonaws.com/doc/2011-06-15/',
  monitoring: 'http://monitoring.amazonaws.com/doc/2010-08-01/',
  ec2: 'http://ec2.amazonaws.com/doc/2016-11-15/',
};
const IAM_PREFIX: Record<string, string> = { sts: 'sts', monitoring: 'cloudwatch', ec2: 'ec2', tagging: 'tag' };
const MAX_SKEW_MS = 15 * 60_000;

export const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Deterministic noise in [0, 1) for a seed and a time. */
export function noise(seed: string, t: number): number {
  return createHash('sha256').update(`${seed}|${t}`).digest().readUInt32BE(0) / 2 ** 32;
}

export interface GaugeOptions {
  /** Average value. */
  base: number;
  /** Swing around the average over a cycle (fraction of base). */
  swing?: number;
  cycleMinutes?: number;
  /** Random jitter (fraction of the value). */
  jitter?: number;
  /** Samples in each minute (EC2 basic monitoring: 0.2). */
  samplesPerMinute?: number;
  /** Spread of min and max around the average (fraction). */
  spread?: number;
  floor?: number;
  ceiling?: number;
  seed?: string;
}

/** A gauge (CPUUtilization, Duration, queue age…): count samples per period around a wave. */
export function gauge(o: GaugeOptions): FakeSeries {
  const seed = o.seed ?? String(o.base);
  return (t, periodSeconds) => {
    const cycle = (o.cycleMinutes ?? 240) * 60_000;
    const wave = 1 + (o.swing ?? 0.3) * Math.sin((2 * Math.PI * t) / cycle);
    const jitter = 1 + (o.jitter ?? 0.1) * (2 * noise(seed, t) - 1);
    const avg = Math.min(o.ceiling ?? Infinity, Math.max(o.floor ?? 0, o.base * wave * jitter));
    const count = Math.max(1, Math.round((o.samplesPerMinute ?? 1) * (periodSeconds / 60)));
    const spread = o.spread ?? 0.25;
    const min = Math.max(o.floor ?? 0, avg * (1 - spread * noise(`${seed}:min`, t)));
    const max = Math.min(o.ceiling ?? Infinity, avg * (1 + spread * noise(`${seed}:max`, t)));
    return { count, sum: avg * count, min: Math.min(min, avg), max: Math.max(max, avg) };
  };
}

/** A count (Invocations, Errors, NumberOfMessagesSent): every event is one sample of 1. */
export function counter(o: { perMinute: number; swing?: number; cycleMinutes?: number; jitter?: number; seed?: string }): FakeSeries {
  const seed = o.seed ?? String(o.perMinute);
  return (t, periodSeconds) => {
    const cycle = (o.cycleMinutes ?? 240) * 60_000;
    const wave = 1 + (o.swing ?? 0.4) * Math.sin((2 * Math.PI * t) / cycle);
    const jitter = 1 + (o.jitter ?? 0.3) * (2 * noise(seed, t) - 1);
    const n = Math.round(o.perMinute * (periodSeconds / 60) * wave * jitter);
    return n > 0 ? { count: n, sum: n, min: 1, max: 1 } : null;
  };
}

export const metricId = (namespace: string, metricName: string, dimensions: Record<string, string> = {}) =>
  `${namespace}|${metricName}|${Object.keys(dimensions)
    .sort()
    .map((k) => `${k}=${dimensions[k]}`)
    .join(',')}`;

interface Principal {
  secret: string;
  token: string | null;
  expiresAt: number | null;
  account: string;
  arn: string;
  userId: string;
}

class FakeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const token = (offset: number) => Buffer.from(JSON.stringify({ offset })).toString('base64');
const offsetOf = (t: string | undefined): number => {
  if (!t) return 0;
  try {
    const o = Number((JSON.parse(Buffer.from(t, 'base64').toString('utf8')) as { offset?: unknown }).offset);
    if (Number.isInteger(o) && o >= 0) return o;
  } catch {
    // fall through
  }
  throw new FakeError(400, 'InvalidParameterValue', 'The specified NextToken is not valid.');
};

/** "20240102T030405Z" → epoch ms */
const parseAmzDate = (s: string): number => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
const fmtAmzDate = (t: number) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export class FakeAws {
  readonly calls: FakeCall[] = [];
  readonly deny: Set<string>;
  readonly roles: Map<string, FakeRole>;
  readonly keys: Map<string, string>;
  readonly account: string;
  private readonly temporary = new Map<string, Principal>();
  private readonly faults = new Map<string, Array<'throttle' | 'unavailable'>>();
  private issued = 0;
  private requests = 0;

  constructor(readonly opts: FakeAwsOptions = {}) {
    this.account = opts.account ?? '111122223333';
    this.deny = new Set(opts.deny ?? []);
    this.roles = new Map(Object.entries(opts.roles ?? {}));
    this.keys = new Map(Object.entries(opts.keys ?? {}));
  }

  get now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** Makes the next `times` calls of an IAM action fail with throttling or a 503. */
  failNext(iamAction: string, kind: 'throttle' | 'unavailable' = 'throttle', times = 1): void {
    const list = this.faults.get(iamAction) ?? [];
    for (let i = 0; i < times; i++) list.push(kind);
    this.faults.set(iamAction, list);
  }

  /** Calls of an IAM action ("cloudwatch:GetMetricData"), optionally in one region. */
  callsOf(iamAction: string, region?: string): FakeCall[] {
    return this.calls.filter((c) => c.iamAction === iamAction && (!region || c.region === region));
  }

  readonly fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const headers = new Headers(init.headers as HeadersInit);
    const body = typeof init.body === 'string' ? init.body : '';
    const json = (headers.get('content-type') ?? '').startsWith('application/x-amz-json');
    const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(headers.get('authorization') ?? '');
    const service = auth?.[4] ?? (/^(\w+)\./.exec(u.hostname)?.[1] || 'sts');
    const region = auth?.[3] ?? 'us-east-1';
    const params = json ? {} : Object.fromEntries(new URLSearchParams(body));
    let payload: Record<string, unknown> | undefined;
    if (json) {
      try {
        payload = JSON.parse(body || '{}') as Record<string, unknown>;
      } catch {
        payload = {};
      }
    }
    const action = json ? (headers.get('x-amz-target') ?? '').split('.').pop() ?? '' : (params.Action ?? '');
    const call: FakeCall = { service, action, iamAction: `${IAM_PREFIX[service] ?? service}:${action}`, region, accessKeyId: auth?.[1] ?? '', params, payload, status: 200 };
    this.calls.push(call);
    const requestId = `fake-${++this.requests}`;
    try {
      if (!auth) throw new FakeError(403, 'MissingAuthenticationToken', 'Request is missing Authentication Token');
      if (u.hostname.endsWith('.amazonaws.com') && u.hostname !== `${service}.${region}.amazonaws.com`) {
        throw new FakeError(403, 'SignatureDoesNotMatch', `Credential should be scoped to a valid region and service for ${u.hostname}.`);
      }
      const who = this.authenticate(service, auth, u, headers, body, init.method ?? 'GET');
      const fault = this.faults.get(call.iamAction)?.shift();
      if (fault === 'throttle') throw throttle(service);
      if (fault === 'unavailable') throw new FakeError(503, service === 'tagging' ? 'ServiceUnavailableException' : 'ServiceUnavailable', 'Service is unavailable. Try again later.');
      if (this.deny.has(call.iamAction)) throw accessDenied(service, who.arn, call.iamAction);
      const text = this.dispatch(service, action, region, who, params, payload ?? {});
      return new Response(text, { status: 200, headers: this.headers(json, requestId) });
    } catch (err) {
      if (!(err instanceof FakeError)) throw err;
      call.status = err.status;
      return new Response(errorBody(service, err, requestId), { status: err.status, headers: this.headers(json, requestId, service === 'tagging' ? err.code : undefined) });
    }
  };

  private xml(service: string, action: string, result: string): string {
    return `<${action}Response xmlns="${API_NS[service]}"><${action}Result>${result}</${action}Result><ResponseMetadata><RequestId>fake-${this.requests}</RequestId></ResponseMetadata></${action}Response>`;
  }

  private headers(json: boolean, requestId: string, errorType?: string): Record<string, string> {
    const h: Record<string, string> = { 'content-type': json ? 'application/x-amz-json-1.1' : 'text/xml', 'x-amzn-requestid': requestId, date: new Date(this.now).toUTCString() };
    if (errorType) h['x-amzn-errortype'] = `${errorType}:`;
    return h;
  }

  private authenticate(service: string, auth: RegExpExecArray, u: URL, headers: Headers, body: string, method: string): Principal {
    const [, accessKeyId, , region, , signedHeaders, signature] = auth;
    const who = this.principal(accessKeyId!);
    const badToken = service === 'ec2' ? 'AuthFailure' : service === 'tagging' ? 'UnrecognizedClientException' : 'InvalidClientTokenId';
    if (!who) throw new FakeError(service === 'tagging' ? 400 : 403, badToken, 'The security token included in the request is invalid.');
    if (who.token && headers.get('x-amz-security-token') !== who.token) throw new FakeError(service === 'tagging' ? 400 : 403, badToken, 'The security token included in the request is invalid.');
    if (who.expiresAt && this.now > who.expiresAt) {
      throw new FakeError(service === 'tagging' ? 400 : 403, service === 'tagging' ? 'ExpiredTokenException' : 'ExpiredToken', 'The security token included in the request is expired');
    }
    const signedAt = parseAmzDate(headers.get('x-amz-date') ?? '');
    if (!Number.isFinite(signedAt) || Math.abs(this.now - signedAt) > MAX_SKEW_MS) {
      const stamp = headers.get('x-amz-date') ?? '';
      if (service === 'ec2') throw new FakeError(400, 'RequestExpired', 'Request has expired.');
      const msg = `Signature expired: ${stamp} is now earlier than ${fmtAmzDate(this.now - MAX_SKEW_MS)} (${fmtAmzDate(this.now)} - 15 min.)`;
      throw new FakeError(service === 'tagging' ? 400 : 403, service === 'tagging' ? 'InvalidSignatureException' : 'SignatureDoesNotMatch', msg);
    }
    const names = signedHeaders!.split(';');
    if (!names.includes('host') || !names.includes('x-amz-date')) throw new FakeError(403, 'IncompleteSignature', 'The request must sign the host and x-amz-date headers.');
    const expected = signRequest(
      { method, path: u.pathname || '/', query: u.search.slice(1), headers: names.map((n) => [n, n === 'host' ? u.host : (headers.get(n) ?? '')]), body },
      { region: region!, service, credentials: { accessKeyId: accessKeyId!, secretAccessKey: who.secret, sessionToken: null }, date: new Date(signedAt) },
    ).signature;
    if (expected !== signature) {
      if (service === 'ec2') throw new FakeError(401, 'AuthFailure', 'AWS was not able to validate the provided access credentials');
      const msg = 'The request signature we calculated does not match the signature you provided. Check your AWS Secret Access Key and signing method. Consult the service documentation for details.';
      throw new FakeError(service === 'tagging' ? 400 : 403, service === 'tagging' ? 'InvalidSignatureException' : 'SignatureDoesNotMatch', msg);
    }
    return who;
  }

  private principal(accessKeyId: string): Principal | null {
    const temp = this.temporary.get(accessKeyId);
    if (temp) return temp;
    const secret = this.keys.get(accessKeyId);
    if (!secret) return null;
    const user = this.opts.users?.[accessKeyId] ?? 'opsvorn';
    return { secret, token: null, expiresAt: null, account: this.account, arn: `arn:aws:iam::${this.account}:user/${user}`, userId: `AIDA${hex(accessKeyId, 16).toUpperCase()}` };
  }

  private region(who: Principal, region: string): FakeRegion {
    return this.opts.accounts?.[who.account]?.[region] ?? this.opts.regions?.[region] ?? {};
  }

  private dispatch(service: string, action: string, region: string, who: Principal, p: Record<string, string>, payload: Record<string, unknown>): string {
    const key = `${service}:${action}`;
    switch (key) {
      case 'sts:GetCallerIdentity':
        return this.xml('sts', action, `<Arn>${esc(who.arn)}</Arn><UserId>${esc(who.userId)}</UserId><Account>${who.account}</Account>`);
      case 'sts:AssumeRole':
        return this.assumeRole(who, p);
      case 'monitoring:ListMetrics':
        return this.listMetrics(this.region(who, region), p);
      case 'monitoring:GetMetricData':
        return this.getMetricData(this.region(who, region), p);
      case 'ec2:DescribeInstances':
        return this.describeInstances(this.region(who, region), who, p);
      case 'tagging:GetResources':
        return this.getResources(this.region(who, region), payload);
      default:
        throw new FakeError(400, service === 'tagging' ? 'UnknownOperationException' : 'InvalidAction', `Could not find operation ${action} for version`);
    }
  }

  private assumeRole(who: Principal, p: Record<string, string>): string {
    const roleArn = p.RoleArn ?? '';
    const sessionName = p.RoleSessionName ?? '';
    if (!/^[\w+=,.@-]{2,64}$/.test(sessionName)) throw new FakeError(400, 'ValidationError', `1 validation error detected: Value '${sessionName}' at 'roleSessionName' failed to satisfy constraint`);
    const duration = Number(p.DurationSeconds ?? 3600);
    if (!Number.isInteger(duration) || duration < 900 || duration > 43_200) throw new FakeError(400, 'ValidationError', 'The requested DurationSeconds exceeds the MaxSessionDuration set for this role.');
    const role = this.roles.get(roleArn);
    const allowed = role && (!role.externalId || role.externalId === p.ExternalId) && (!role.trusted || role.trusted.includes(who.arn));
    if (!allowed) throw new FakeError(403, 'AccessDenied', `User: ${who.arn} is not authorized to perform: sts:AssumeRole on resource: ${roleArn}`);
    const n = ++this.issued;
    const accessKeyId = `ASIAFAKE${String(n).padStart(12, '0')}`;
    const roleAccount = /^arn:aws[\w-]*:iam::(\d{12}):role\//.exec(roleArn)?.[1] ?? this.account;
    const roleName = roleArn.split('/').pop()!;
    const roleId = `AROA${hex(roleArn, 16).toUpperCase()}`;
    const temp: Principal = {
      secret: `fake/${hex(`${accessKeyId}:secret`, 32)}`,
      token: `FwoGZXIvYXdzE${hex(`${accessKeyId}:token`, 48)}`,
      expiresAt: this.now + duration * 1000,
      account: roleAccount,
      arn: `arn:aws:sts::${roleAccount}:assumed-role/${roleName}/${sessionName}`,
      userId: `${roleId}:${sessionName}`,
    };
    this.temporary.set(accessKeyId, temp);
    return this.xml(
      'sts',
      'AssumeRole',
      `<AssumedRoleUser><AssumedRoleId>${esc(temp.userId)}</AssumedRoleId><Arn>${esc(temp.arn)}</Arn></AssumedRoleUser>` +
        `<Credentials><AccessKeyId>${accessKeyId}</AccessKeyId><SecretAccessKey>${esc(temp.secret)}</SecretAccessKey><SessionToken>${esc(temp.token!)}</SessionToken>` +
        `<Expiration>${new Date(temp.expiresAt!).toISOString().replace(/\.\d{3}Z$/, 'Z')}</Expiration></Credentials>`,
    );
  }

  private listMetrics(r: FakeRegion, p: Record<string, string>): string {
    const all = (r.metrics ?? []).filter((m) => (!p.Namespace || m.namespace === p.Namespace) && (!p.MetricName || m.metricName === p.MetricName));
    const offset = offsetOf(p.NextToken);
    const size = this.opts.listPageSize ?? 500;
    const page = all.slice(offset, offset + size);
    const members = page
      .map((m) => {
        const dims = Object.entries(m.dimensions ?? {})
          .map(([k, v]) => `<member><Name>${esc(k)}</Name><Value>${esc(v)}</Value></member>`)
          .join('');
        return `<member><Namespace>${esc(m.namespace)}</Namespace><MetricName>${esc(m.metricName)}</MetricName><Dimensions>${dims}</Dimensions></member>`;
      })
      .join('');
    const next = offset + size < all.length ? `<NextToken>${token(offset + size)}</NextToken>` : '';
    return this.xml('monitoring', 'ListMetrics', `<Metrics>${members}</Metrics>${next}`);
  }

  private getMetricData(r: FakeRegion, p: Record<string, string>): string {
    interface Query {
      id: string;
      metric: FakeMetric | undefined;
      period: number;
      stat: string;
      returnData: boolean;
    }
    const queries: Query[] = [];
    for (let i = 1; p[`MetricDataQueries.member.${i}.Id`] !== undefined; i++) {
      const q = `MetricDataQueries.member.${i}`;
      const id = p[`${q}.Id`]!;
      if (!/^[a-z][a-zA-Z0-9_]{0,254}$/.test(id)) throw new FakeError(400, 'ValidationError', `The value ${id} for parameter MetricDataQueries.member.${i}.Id is not valid.`);
      const dims: Record<string, string> = {};
      for (let j = 1; p[`${q}.MetricStat.Metric.Dimensions.member.${j}.Name`] !== undefined; j++) {
        dims[p[`${q}.MetricStat.Metric.Dimensions.member.${j}.Name`]!] = p[`${q}.MetricStat.Metric.Dimensions.member.${j}.Value`] ?? '';
      }
      const want = metricId(p[`${q}.MetricStat.Metric.Namespace`] ?? '', p[`${q}.MetricStat.Metric.MetricName`] ?? '', dims);
      const period = Number(p[`${q}.MetricStat.Period`]);
      if (!Number.isInteger(period) || period < 1 || (period >= 60 && period % 60 !== 0)) throw new FakeError(400, 'ValidationError', `The parameter MetricDataQueries.member.${i}.MetricStat.Period must be a multiple of 60.`);
      queries.push({
        id,
        metric: (r.metrics ?? []).find((m) => metricId(m.namespace, m.metricName, m.dimensions) === want),
        period,
        stat: p[`${q}.MetricStat.Stat`] ?? 'Average',
        returnData: p[`${q}.ReturnData`] !== 'false',
      });
    }
    if (!queries.length) throw new FakeError(400, 'ValidationError', 'The parameter MetricDataQueries is required.');
    if (queries.length > 500) throw new FakeError(400, 'ValidationError', 'The collection MetricDataQueries must not have a size greater than 500.');
    if (new Set(queries.map((q) => q.id)).size !== queries.length) throw new FakeError(400, 'ValidationError', 'The values for parameter id in MetricDataQueries are not unique.');
    const start = Date.parse(p.StartTime ?? '');
    const end = Date.parse(p.EndTime ?? '');
    if (!(start < end)) throw new FakeError(400, 'ValidationError', 'The parameter StartTime must be less than the parameter EndTime.');

    // Every datapoint in request order, then one page of them.
    const points: Array<{ q: number; t: number; v: number }> = [];
    const statuses = new Map<number, string>();
    queries.forEach((q, qi) => {
      if (!q.returnData) return;
      if (q.metric?.status) {
        statuses.set(qi, q.metric.status);
        return;
      }
      if (!q.metric) return;
      const series = q.metric.value ?? gauge({ base: 10, seed: metricId(q.metric.namespace, q.metric.metricName, q.metric.dimensions) });
      const step = q.period * 1000;
      for (let t = Math.floor(start / step) * step; t < end; t += step) {
        if (t < start) continue;
        const dp = series(t, q.period);
        if (!dp || !(dp.count > 0)) continue;
        const v = statValue(q.stat, dp);
        if (v !== null) points.push({ q: qi, t, v });
      }
    });
    const offset = offsetOf(p.NextToken);
    const size = this.opts.dataPageSize ?? 100_800;
    const page = points.slice(offset, offset + size);
    const more = offset + size < points.length;
    const order: number[] = [];
    const byQuery = new Map<number, Array<{ t: number; v: number }>>();
    for (const pt of page) {
      let list = byQuery.get(pt.q);
      if (!list) {
        list = [];
        byQuery.set(pt.q, list);
        order.push(pt.q);
      }
      list.push(pt);
    }
    if (offset === 0) {
      // Queries without data (and failed ones) are answered once, on the first page.
      queries.forEach((q, qi) => {
        if (q.returnData && !byQuery.has(qi) && !points.some((pt) => pt.q === qi)) order.push(qi);
      });
    }
    const lastOf = new Map<number, number>();
    points.forEach((pt, i) => lastOf.set(pt.q, i));
    const results = order
      .map((qi) => {
        const q = queries[qi]!;
        const list = byQuery.get(qi) ?? [];
        const failed = statuses.get(qi);
        const status = failed ?? ((lastOf.get(qi) ?? -1) >= offset + size ? 'PartialData' : 'Complete');
        const messages = failed ? `<Messages><member><Code>${failed}</Code><Value>${failed === 'Forbidden' ? 'You are not authorized to access this metric.' : 'Internal error.'}</Value></member></Messages>` : '<Messages/>';
        return (
          `<member><Id>${q.id}</Id><Label>${esc(q.metric?.metricName ?? q.id)}</Label>` +
          `<Timestamps>${list.map((x) => `<member>${new Date(x.t).toISOString().replace(/\.\d{3}Z$/, 'Z')}</member>`).join('')}</Timestamps>` +
          `<Values>${list.map((x) => `<member>${x.v}</member>`).join('')}</Values><StatusCode>${status}</StatusCode>${messages}</member>`
        );
      })
      .join('');
    return this.xml('monitoring', 'GetMetricData', `<MetricDataResults>${results}</MetricDataResults>${more ? `<NextToken>${token(offset + size)}</NextToken>` : ''}<Messages/>`);
  }

  private describeInstances(r: FakeRegion, who: Principal, p: Record<string, string>): string {
    const filters: Array<{ name: string; values: string[] }> = [];
    for (let i = 1; p[`Filter.${i}.Name`] !== undefined; i++) {
      const values: string[] = [];
      for (let j = 1; p[`Filter.${i}.Value.${j}`] !== undefined; j++) values.push(p[`Filter.${i}.Value.${j}`]!);
      filters.push({ name: p[`Filter.${i}.Name`]!, values });
    }
    const max = p.MaxResults ? Number(p.MaxResults) : 1000;
    if (!Number.isInteger(max) || max < 5 || max > 1000) throw new FakeError(400, 'InvalidParameterValue', `Value (${p.MaxResults}) for parameter maxResults is invalid. Expecting a value between 5 and 1000.`);
    const match = (inst: FakeInstance) =>
      filters.every((f) => {
        if (f.name === 'instance-state-name') return f.values.includes(inst.state ?? 'running');
        if (f.name === 'instance-id') return f.values.includes(inst.id);
        if (f.name.startsWith('tag:')) return f.values.includes(inst.tags?.[f.name.slice(4)] ?? '\u0000');
        throw new FakeError(400, 'InvalidParameterValue', `The filter '${f.name}' is invalid`);
      });
    const all = (r.instances ?? []).filter(match);
    const offset = offsetOf(p.NextToken);
    const size = Math.min(max, this.opts.ec2PageSize ?? max);
    const page = all.slice(offset, offset + size);
    const items = page
      .map((inst, i) => {
        const state = inst.state ?? 'running';
        const tags = Object.entries(inst.tags ?? {})
          .map(([k, v]) => `<item><key>${esc(k)}</key><value>${esc(v)}</value></item>`)
          .join('');
        const fields = [
          `<instanceId>${inst.id}</instanceId>`,
          `<imageId>${inst.imageId ?? 'ami-0abcdef1234567890'}</imageId>`,
          `<instanceState><code>${{ pending: 0, running: 16, stopping: 64, stopped: 80, terminated: 48 }[state]}</code><name>${state}</name></instanceState>`,
          `<privateDnsName>ip-${(inst.privateIp ?? '10.0.0.10').replace(/\./g, '-')}.ec2.internal</privateDnsName>`,
          `<instanceType>${inst.type ?? 't3.medium'}</instanceType>`,
          `<launchTime>${inst.launchTime ?? '2024-11-02T08:15:00.000Z'}</launchTime>`,
          `<placement><availabilityZone>${inst.az ?? 'us-east-1a'}</availabilityZone><groupName/><tenancy>default</tenancy></placement>`,
          inst.platform ? `<platform>${inst.platform}</platform>` : '',
          `<monitoring><state>disabled</state></monitoring>`,
          inst.privateIp ? `<privateIpAddress>${inst.privateIp}</privateIpAddress>` : '',
          inst.publicIp ? `<ipAddress>${inst.publicIp}</ipAddress>` : '',
          `<architecture>${inst.architecture ?? 'x86_64'}</architecture>`,
          `<rootDeviceType>ebs</rootDeviceType>`,
          tags ? `<tagSet>${tags}</tagSet>` : '',
          `<virtualizationType>hvm</virtualizationType>`,
          inst.coreCount ? `<cpuOptions><coreCount>${inst.coreCount}</coreCount><threadsPerCore>${inst.threadsPerCore ?? 2}</threadsPerCore></cpuOptions>` : '',
          `<platformDetails>${esc(inst.platformDetails ?? (inst.platform === 'windows' ? 'Windows' : 'Linux/UNIX'))}</platformDetails>`,
        ].join('');
        return `<item><reservationId>r-${hex(`${inst.id}:${offset + i}`, 17)}</reservationId><ownerId>${who.account}</ownerId><groupSet/><instancesSet><item>${fields}</item></instancesSet></item>`;
      })
      .join('');
    const next = offset + size < all.length ? `<nextToken>${token(offset + size)}</nextToken>` : '';
    return `<?xml version="1.0" encoding="UTF-8"?>\n<DescribeInstancesResponse xmlns="${API_NS.ec2}"><requestId>fake-${this.requests}</requestId><reservationSet>${items}</reservationSet>${next}</DescribeInstancesResponse>`;
  }

  private getResources(r: FakeRegion, payload: Record<string, unknown>): string {
    const per = payload.ResourcesPerPage === undefined ? 50 : Number(payload.ResourcesPerPage);
    if (!Number.isInteger(per) || per < 1 || per > 100) throw new FakeError(400, 'InvalidParameterException', 'ResourcesPerPage must be between 1 and 100');
    const all = Object.entries(r.resources ?? {});
    const offset = offsetOf(typeof payload.PaginationToken === 'string' && payload.PaginationToken ? payload.PaginationToken : undefined);
    const page = all.slice(offset, offset + per);
    return JSON.stringify({
      PaginationToken: offset + per < all.length ? token(offset + per) : '',
      ResourceTagMappingList: page.map(([arn, tags]) => ({ ResourceARN: arn, Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) })),
    });
  }
}

export function fakeAws(opts: FakeAwsOptions = {}): FakeAws {
  return new FakeAws(opts);
}

export interface FakeAwsServer {
  /** "http://127.0.0.1:<port>": an account's endpointUrl. */
  url: string;
  close(): Promise<void>;
}

/** Serves the fake over HTTP on 127.0.0.1 (an ephemeral port by default), for accounts with an endpointUrl. */
export async function serveFakeAws(fake: FakeAws, port = 0): Promise<FakeAwsServer> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
      fake
        .fetch(`http://${req.headers.host ?? '127.0.0.1'}${req.url ?? '/'}`, { method: req.method ?? 'GET', headers, body: Buffer.concat(chunks).toString('utf8') })
        .then(async (r) => {
          const text = await r.text();
          res.statusCode = r.status;
          r.headers.forEach((v, k) => res.setHeader(k, v));
          res.end(text);
        })
        .catch((err: unknown) => {
          res.statusCode = 500;
          res.end(String(err));
        });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const { port: bound } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${bound}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function statValue(stat: string, dp: FakeDatapoint): number | null {
  switch (stat) {
    case 'SampleCount':
      return dp.count;
    case 'Sum':
      return dp.sum;
    case 'Minimum':
      return dp.min;
    case 'Maximum':
      return dp.max;
    case 'Average':
      return dp.sum / dp.count;
    default:
      return null;
  }
}

function hex(seed: string, len: number): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, len);
}

function throttle(service: string): FakeError {
  if (service === 'ec2') return new FakeError(503, 'RequestLimitExceeded', 'Request limit exceeded.');
  if (service === 'tagging') return new FakeError(400, 'ThrottledException', 'Rate exceeded');
  return new FakeError(400, 'Throttling', 'Rate exceeded');
}

function accessDenied(service: string, arn: string, iamAction: string): FakeError {
  const msg = `User: ${arn} is not authorized to perform: ${iamAction} because no identity-based policy allows the ${iamAction} action`;
  if (service === 'ec2') return new FakeError(403, 'UnauthorizedOperation', `You are not authorized to perform this operation. ${msg}`);
  if (service === 'tagging') return new FakeError(400, 'AccessDeniedException', msg);
  return new FakeError(403, 'AccessDenied', msg);
}

function errorBody(service: string, err: FakeError, requestId: string): string {
  if (service === 'tagging') return JSON.stringify({ __type: err.code, Message: err.message });
  if (service === 'ec2') return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Errors><Error><Code>${err.code}</Code><Message>${esc(err.message)}</Message></Error></Errors><RequestID>${requestId}</RequestID></Response>`;
  return `<ErrorResponse xmlns="${API_NS[service] ?? API_NS.sts}"><Error><Type>Sender</Type><Code>${err.code}</Code><Message>${esc(err.message)}</Message></Error><RequestId>${requestId}</RequestId></ErrorResponse>`;
}
