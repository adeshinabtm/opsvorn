import { describe, expect, it } from 'vitest';
import { awsChaosApi } from '../src/chaos/aws';
import type { Ctx } from '../src/engine/context';
import type { OpenCloudAccount } from '../src/telemetry/cloud/registry';

// Access-key accounts never read the context (only assumed roles derive an external id from it).
const ctx = {} as Ctx;
const KEY = 'AKIAIOSFODNN7EXAMPLE';
const account = { id: 'acc-1', provider: 'aws', name: 'Prod', config: { regions: ['us-east-1'] }, secrets: { accessKeyId: KEY, secretAccessKey: 'secret' } } as unknown as OpenCloudAccount;

interface Req {
  method: string;
  url: string;
  body: string;
  headers: Headers;
}

function fakeAws(respond: (req: Req) => { status?: number; body: string; headers?: Record<string, string> }) {
  const calls: Req[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const req = { method: init.method ?? 'GET', url, body: typeof init.body === 'string' ? init.body : '', headers: new Headers(init.headers as HeadersInit) };
    calls.push(req);
    const r = respond(req);
    return new Response(r.body, { status: r.status ?? 200, headers: r.headers });
  };
  return { calls, fetch };
}

const instance = (id: string, state: string, tags: Record<string, string>) =>
  `<item><instanceId>${id}</instanceId><instanceState><code>16</code><name>${state}</name></instanceState><placement><availabilityZone>us-east-1a</availabilityZone></placement><tagSet>${Object.entries(
    tags,
  )
    .map(([k, v]) => `<item><key>${k}</key><value>${v}</value></item>`)
    .join('')}</tagSet></item>`;

const page = (items: string, next?: string) =>
  `<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet><item><instancesSet>${items}</instancesSet></item></reservationSet>${next ? `<nextToken>${next}</nextToken>` : ''}</DescribeInstancesResponse>`;

describe('chaos AWS cloud API', () => {
  it('finds EC2 instances by tag across pages, with signed query-protocol calls', async () => {
    const aws = fakeAws((req) => ({ body: req.body.includes('NextToken=') ? page(instance('i-2', 'stopped', { service: 'web' })) : page(instance('i-1', 'running', { Name: 'web-1', service: 'web' }), 'tok') }));
    const found = await awsChaosApi({ fetch: aws.fetch }).aws.describeInstances(ctx, account, 'us-east-1', { service: 'web' });
    expect(found).toEqual([
      { instanceId: 'i-1', name: 'web-1', state: 'running', tags: { Name: 'web-1', service: 'web' }, az: 'us-east-1a' },
      { instanceId: 'i-2', name: null, state: 'stopped', tags: { service: 'web' }, az: 'us-east-1a' },
    ]);
    expect(aws.calls).toHaveLength(2);
    expect(aws.calls[0]).toMatchObject({ method: 'POST', url: 'https://ec2.us-east-1.amazonaws.com/' });
    expect(aws.calls[0]!.body).toContain('Action=DescribeInstances');
    expect(aws.calls[0]!.body).toContain('Filter.1.Name=tag%3Aservice&Filter.1.Value.1=web');
    expect(aws.calls[1]!.body).toContain('NextToken=tok');
    expect(aws.calls[0]!.headers.get('authorization')).toMatch(new RegExp(`^AWS4-HMAC-SHA256 Credential=${KEY}/\\d{8}/us-east-1/ec2/aws4_request`));
  });

  it('stops instances by id', async () => {
    const aws = fakeAws(() => ({ body: '<StopInstancesResponse/>' }));
    await awsChaosApi({ fetch: aws.fetch }).aws.stopInstances(ctx, account, 'eu-west-1', ['i-1', 'i-2']);
    expect(aws.calls[0]!.url).toBe('https://ec2.eu-west-1.amazonaws.com/');
    expect(aws.calls[0]!.body).toContain('Action=StopInstances');
    expect(aws.calls[0]!.body).toContain('InstanceId.1=i-1&InstanceId.2=i-2');
  });

  it('starts, reads and stops FIS experiments over REST-JSON', async () => {
    const aws = fakeAws((req) => {
      const status = req.method === 'POST' ? 'initiating' : req.method === 'GET' ? 'running' : 'stopping';
      return { body: JSON.stringify({ experiment: { id: 'EXP1', state: { status, reason: req.method === 'DELETE' ? 'Stopped by Opsvorn' : undefined } } }) };
    });
    const api = awsChaosApi({ fetch: aws.fetch }).aws;
    expect(await api.startFisExperiment(ctx, account, 'us-east-1', 'EXT123', 'tok-1')).toEqual({ experimentId: 'EXP1', state: 'initiating', reason: null });
    expect(await api.getFisExperiment(ctx, account, 'us-east-1', 'EXP1')).toEqual({ experimentId: 'EXP1', state: 'running', reason: null });
    expect(await api.stopFisExperiment(ctx, account, 'us-east-1', 'EXP1')).toEqual({ experimentId: 'EXP1', state: 'stopping', reason: 'Stopped by Opsvorn' });

    expect(aws.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://fis.us-east-1.amazonaws.com/experiments',
      'GET https://fis.us-east-1.amazonaws.com/experiments/EXP1',
      'DELETE https://fis.us-east-1.amazonaws.com/experiments/EXP1',
    ]);
    expect(JSON.parse(aws.calls[0]!.body)).toMatchObject({ clientToken: 'tok-1', experimentTemplateId: 'EXT123' });
    expect(aws.calls[1]!.body).toBe('');
    expect(aws.calls[2]!.headers.get('authorization')).toContain('/us-east-1/fis/aws4_request');
  });

  it('reports FIS errors with their AWS code and refuses non-AWS accounts', async () => {
    const aws = fakeAws(() => ({ status: 403, body: JSON.stringify({ message: 'not allowed' }), headers: { 'x-amzn-errortype': 'AccessDeniedException' } }));
    await expect(awsChaosApi({ fetch: aws.fetch }).aws.getFisExperiment(ctx, account, 'us-east-1', 'EXP1')).rejects.toThrow(/AccessDeniedException: not allowed/);
    const gcp = { ...account, provider: 'gcp' } as OpenCloudAccount;
    await expect(awsChaosApi({ fetch: aws.fetch }).aws.stopInstances(ctx, gcp, 'us-east-1', ['i-1'])).rejects.toThrow(/not an AWS account/);
  });
});
