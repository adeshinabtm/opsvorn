// AWS actions (EC2 reboot, Lambda invoke, SSM SendCommand) signed with SigV4; no SDK needed.
import { parseBody, type HttpResponse } from '../httpclient';
import type { ResolvedConnection } from '../connections';
import { signV4 } from '../sigv4';
import { errorText, send, trimSlash, type CallOptions } from './net';
import { ActionError, invalid, jsonValue, list, requireConnection, str, type ActionContext, type ActionHandler } from './types';

const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const INSTANCE_RE = /^i-[0-9a-f]{8,17}$/;

interface AwsCall {
  service: string;
  region: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

function regionOf(conn: ResolvedConnection, override: unknown): string {
  const region = str(override) || str(conn.config.region) || 'us-east-1';
  if (!REGION_RE.test(region)) throw invalid(`"${region}" is not an AWS region`);
  return region;
}

export function awsEndpoint(conn: ResolvedConnection, service: string, region: string): string {
  const override = str(conn.config.endpoint);
  return override ? trimSlash(override) : `https://${service}.${region}.amazonaws.com`;
}

async function awsSend(conn: ResolvedConnection, call: AwsCall, opts: CallOptions): Promise<HttpResponse> {
  const accessKeyId = str(conn.config.accessKeyId);
  const secretAccessKey = conn.secrets.secretAccessKey;
  if (!accessKeyId || !secretAccessKey) throw invalid('The AWS connection is missing its access key');
  const url = `${awsEndpoint(conn, call.service, call.region)}${call.path}`;
  const headers = signV4({ method: call.method, url, headers: call.headers, body: call.body ?? '', service: call.service, region: call.region }, { accessKeyId, secretAccessKey, sessionToken: conn.secrets.sessionToken });
  delete headers.host;
  return send({ method: call.method, url, headers, body: call.body }, opts);
}

function awsError(service: string, res: HttpResponse): ActionError {
  const body = parseBody(res);
  let code = /<Code>([^<]+)<\/Code>/.exec(res.body)?.[1];
  if (!code && body && typeof body === 'object') code = String((body as Record<string, unknown>).__type ?? (body as Record<string, unknown>).code ?? '').split('#').pop() || undefined;
  const msg = errorText(res);
  const throttled = /Throttl|TooManyRequests|RequestLimitExceeded/i.test(code ?? '');
  const retryable = res.status >= 500 || res.status === 429 || throttled;
  return new ActionError(`${service} returned HTTP ${res.status}${code ? ` ${code}` : ''}${msg && msg !== code ? `: ${msg}` : ''}`, retryable, { status: res.status, body });
}

const form = (params: Record<string, string>) =>
  Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

const FORM = { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' };

function instanceIds(v: unknown): string[] {
  const ids = [...new Set(list(v))];
  if (!ids.length) throw invalid('Instance IDs are required');
  if (ids.length > 50) throw invalid('At most 50 instances per step');
  const bad = ids.find((id) => !INSTANCE_RE.test(id));
  if (bad) throw invalid(`"${bad}" is not an EC2 instance id`);
  return ids;
}

const opts = (ac: ActionContext): CallOptions => ({ signal: ac.signal, timeoutMs: ac.timeoutMs });

const reboot: ActionHandler = async (inputs, ac) => {
  const conn = requireConnection(ac);
  const ids = instanceIds(inputs.instanceIds);
  const params: Record<string, string> = { Action: 'RebootInstances', Version: '2016-11-15' };
  ids.forEach((id, i) => (params[`InstanceId.${i + 1}`] = id));
  const res = await awsSend(conn, { service: 'ec2', region: regionOf(conn, inputs.region), method: 'POST', path: '/', headers: FORM, body: form(params) }, opts(ac));
  if (res.status !== 200) throw awsError('EC2', res);
  const requestId = /<requestId>([^<]+)<\/requestId>/.exec(res.body)?.[1] ?? null;
  ac.log(`Rebooting ${ids.join(', ')}`);
  return { requestId, instanceIds: ids };
};

const invoke: ActionHandler = async (inputs, ac) => {
  const conn = requireConnection(ac);
  const name = str(inputs.functionName);
  if (!/^[\w:.-]{1,170}$/.test(name)) throw invalid(`"${name}" is not a Lambda function name or ARN`);
  const type = str(inputs.invocationType) || 'RequestResponse';
  if (!['RequestResponse', 'Event', 'DryRun'].includes(type)) throw invalid(`Unknown invocation type "${type}"`);
  const payload = jsonValue(inputs.payload);
  const body = payload === undefined || payload === '' ? '{}' : JSON.stringify(payload);
  const res = await awsSend(
    conn,
    { service: 'lambda', region: regionOf(conn, inputs.region), method: 'POST', path: `/2015-03-31/functions/${encodeURIComponent(name)}/invocations`, headers: { 'content-type': 'application/json', 'x-amz-invocation-type': type }, body },
    opts(ac),
  );
  if (res.status < 200 || res.status >= 300) throw awsError('Lambda', res);
  const functionError = res.headers['x-amz-function-error'] ?? null;
  const output = { statusCode: res.status, payload: res.body ? parseBody({ body: res.body, headers: { 'content-type': 'application/json' } }) : null, functionError };
  if (functionError) throw new ActionError(`The function failed (${functionError})${errorText(res) ? `: ${errorText(res)}` : ''}`, true, output);
  ac.log(`Invoked ${name} (${type}) → ${res.status}`);
  return output;
};

const ssm: ActionHandler = async (inputs, ac) => {
  const conn = requireConnection(ac);
  const ids = instanceIds(inputs.instanceIds);
  const commands = str(inputs.commands)
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim());
  if (!commands.length) throw invalid('Commands are required');
  const payload: Record<string, unknown> = { DocumentName: str(inputs.documentName) || 'AWS-RunShellScript', InstanceIds: ids, Parameters: { commands } };
  const comment = str(inputs.comment) || `Opsvorn workflow ${ac.run.workflowName} run #${ac.run.number}`;
  payload.Comment = comment.slice(0, 100);
  const res = await awsSend(
    conn,
    { service: 'ssm', region: regionOf(conn, inputs.region), method: 'POST', path: '/', headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AmazonSSM.SendCommand' }, body: JSON.stringify(payload) },
    opts(ac),
  );
  if (res.status !== 200) throw awsError('Systems Manager', res);
  const cmd = (parseBody({ body: res.body, headers: { 'content-type': 'application/json' } }) as { Command?: { CommandId?: string; Status?: string } }).Command;
  ac.log(`Sent command ${cmd?.CommandId ?? ''} to ${ids.length} instance${ids.length === 1 ? '' : 's'}`);
  return { commandId: cmd?.CommandId ?? null, status: cmd?.Status ?? null };
};

export async function testAws(conn: ResolvedConnection, callOpts: CallOptions): Promise<string> {
  const region = regionOf(conn, undefined);
  const res = await awsSend(conn, { service: 'sts', region, method: 'POST', path: '/', headers: FORM, body: form({ Action: 'GetCallerIdentity', Version: '2011-06-15' }) }, callOpts);
  if (res.status !== 200) {
    const err = awsError('STS', res);
    throw new ActionError(err.message, false);
  }
  const arn = /<Arn>([^<]+)<\/Arn>/.exec(res.body)?.[1];
  return arn ? `Authenticated as ${arn}` : 'Credentials accepted';
}

export const AWS_ACTIONS: Record<string, ActionHandler> = { 'aws.ec2.reboot': reboot, 'aws.lambda.invoke': invoke, 'aws.ssm.command': ssm };
