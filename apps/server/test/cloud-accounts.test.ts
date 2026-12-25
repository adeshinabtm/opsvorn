import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { cloudAccounts } from '../src/db/schema';
import { registerCloudProvider, unregisterCloudProvider, type OpenCloudAccount } from '../src/telemetry/cloud/registry';
import { cloudPoller } from '../src/telemetry/cloud/poller';
import type { Organization } from '../src/shared/hosting';
import { awsModule } from '../src/telemetry/aws/provider';
import { gcpModule } from '../src/telemetry/gcp/module';
import { bootIntake, type Harness } from './intake-helpers';

const polled: OpenCloudAccount[] = [];

describe('cloud accounts', () => {
  let h: Harness;

  beforeAll(async () => {
    registerCloudProvider({
      provider: 'aws',
      config: z.object({ regions: z.array(z.string()).min(1) }),
      secrets: z.object({ accessKeyId: z.string().min(1), secretAccessKey: z.string().min(1) }),
      externalId: (config) => `acct-${(config.regions as string[])[0]}`,
      async test(_ctx, account) {
        return { ok: account.secrets.secretAccessKey === 'good', message: `checked ${account.externalId}` };
      },
      async poll(_ctx, account) {
        polled.push(account);
        if (account.secrets.secretAccessKey !== 'good') throw new Error('AccessDenied');
        return { records: 3 };
      },
      intervalMs: () => 60_000,
    });
    h = await bootIntake();
  });

  afterAll(async () => {
    unregisterCloudProvider('aws');
    await h?.close();
  });

  it('stores credentials sealed, validates them, and never returns them', async () => {
    const bad = await h.apiRaw('POST', '/cloud/accounts', { provider: 'aws', name: 'Prod', config: { regions: ['us-east-1'] }, secrets: { accessKeyId: 'AKIA' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error ?? bad.body).toMatch(/credentials/);

    // A provider whose module is not registered.
    unregisterCloudProvider('gcp');
    const missing = await h.apiRaw('POST', '/cloud/accounts', { provider: 'gcp', name: 'Proj', secrets: {} });
    registerCloudProvider(gcpModule);
    expect(missing.statusCode).toBe(400);
    expect(missing.body).toMatch(/not available/);

    const acct = await h.api('POST', '/cloud/accounts', {
      provider: 'aws',
      name: 'Prod',
      config: { regions: ['us-east-1'] },
      secrets: { accessKeyId: 'AKIA', secretAccessKey: 'bad' },
      tags: { team: 'core' },
    });
    expect(acct).toMatchObject({ provider: 'aws', externalId: 'acct-us-east-1', status: 'pending', polled: true, secretFields: ['accessKeyId', 'secretAccessKey'] });
    expect(JSON.stringify(acct)).not.toContain('AKIA');
    const [row] = await h.opsvorn.ctx.db.select().from(cloudAccounts);
    expect(row!.secrets).toMatch(/^enc:v1:/);
    expect(row!.secrets).not.toContain('AKIA');

    // Test with an unsaved credential override, reusing the stored access key id.
    expect(await h.api('POST', '/cloud/accounts/test', { id: acct.id, secrets: { secretAccessKey: 'good' } })).toEqual({ ok: true, message: 'checked acct-us-east-1' });

    // A failing poll marks the account as failing; fixing the credentials re-arms it.
    const first = await h.api('POST', `/cloud/accounts/${acct.id}/poll`);
    expect(first.result).toMatchObject({ ok: false, message: 'AccessDenied', records: 0 });
    expect(first.account).toMatchObject({ status: 'error', lastError: 'AccessDenied', lastDataAt: null });

    const fixed = await h.api('PATCH', `/cloud/accounts/${acct.id}`, { secrets: { secretAccessKey: 'good' } });
    expect(fixed).toMatchObject({ status: 'pending', lastError: null, nextPollAt: null, secretFields: ['accessKeyId', 'secretAccessKey'] });
    expect(await cloudPoller(h.opsvorn.ctx).tick()).toBe(1);
    await cloudPoller(h.opsvorn.ctx).stop();
    cloudPoller(h.opsvorn.ctx).start();
    const after = await h.api('GET', `/cloud/accounts/${acct.id}`);
    expect(after).toMatchObject({ status: 'ok', lastError: null });
    expect(after.lastDataAt).not.toBeNull();
    expect(polled.at(-1)!.secrets).toEqual({ accessKeyId: 'AKIA', secretAccessKey: 'good' });
    expect(polled.at(-1)!.tags).toEqual({ team: 'core' });

    // Removing a required credential is rejected; viewers can list but not change accounts.
    expect((await h.apiRaw('PATCH', `/cloud/accounts/${acct.id}`, { secrets: { accessKeyId: null } })).statusCode).toBe(400);
    const viewer = await h.addUser('Vera', 'viewer');
    expect((await h.apiRaw('GET', '/cloud/accounts?provider=aws', undefined, viewer.cookie)).json()).toHaveLength(1);
    expect((await h.apiRaw('DELETE', `/cloud/accounts/${acct.id}`, undefined, viewer.cookie)).statusCode).toBe(403);
    expect(await h.api('DELETE', `/cloud/accounts/${acct.id}`)).toEqual({ ok: true });
    expect(await h.api('GET', '/cloud/accounts')).toEqual([]);
  });

  it('never signs a hosted organization in as the Opsvorn server', async () => {
    registerCloudProvider(awsModule);
    h.opsvorn.ctx.config.organization = { slug: 'acme' } as Organization;
    try {
      const refused = async (provider: string, config: Record<string, unknown>, secrets: Record<string, string> = {}) => {
        const res = await h.apiRaw('POST', '/cloud/accounts/test', { provider, config, secrets });
        expect(res.statusCode, res.body).toBe(400);
        return res.json().error as string;
      };
      const roleArn = 'arn:aws:iam::111122223333:role/opsvorn-polling';
      const subscription = { subscriptionId: '11111111-2222-4333-8444-555555555555', clientId: '11111111-2222-4333-8444-666666666666', tenantId: '11111111-2222-4333-8444-777777777777' };
      expect(await refused('aws', { regions: ['us-east-1'] })).toContain('IAM role or an access key');
      expect(await refused('aws', { regions: ['us-east-1'], roleArn, profile: 'platform' })).toContain('credentials profile');
      expect(await refused('aws', { regions: ['us-east-1'], roleArn, endpointUrl: 'http://10.0.0.1:8080' })).toContain('endpoints');
      expect(await refused('gcp', { projectId: 'acme-prod', auth: 'metadata' })).toContain('service account key');
      expect(await refused('azure', { ...subscription, auth: 'managed_identity' })).toContain('client secret');
      expect(await refused('azure', { ...subscription, auth: 'workload_identity' })).toContain('client secret');
      const role = await h.apiRaw('POST', '/cloud/accounts', { provider: 'aws', name: 'Role', enabled: false, config: { regions: ['us-east-1'], roleArn } });
      expect(role.statusCode, role.body).toBeLessThan(300);
      expect((await h.apiRaw('PATCH', `/cloud/accounts/${role.json().id}`, { config: { regions: ['us-east-1'] } })).statusCode).toBe(400);
    } finally {
      delete h.opsvorn.ctx.config.organization;
    }
  });
});
