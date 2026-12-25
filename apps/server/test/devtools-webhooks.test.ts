// Webhook intake: per-provider signature schemes (good, bad, missing), routing by URL token,
// pings, ignored events, duplicate deliveries, disabled integrations, encodings and the delivery log.
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevtoolsDelivery, DevtoolsIntegration } from '../src/shared/devtools';
import { adapterFor } from '../src/telemetry/devtools/providers';
import { connect, deliver, fixture, type Connected } from './devtools-helpers';
import { bootIntake, type Harness } from './intake-helpers';

let h: Harness;
beforeAll(async () => {
  h = await bootIntake();
});
afterAll(async () => {
  await h?.close();
});

const deliveries = (c: Connected) => h.api<DevtoolsDelivery[]>('GET', `/devtools/integrations/${c.id}/deliveries`);

describe('GitHub (X-Hub-Signature-256)', () => {
  let gh: Connected;
  beforeAll(async () => {
    gh = await connect(h, 'github', { name: 'GitHub acme' });
  });

  it('generates a secret and a tokenized URL', () => {
    expect(gh.secret).toMatch(/^[0-9a-f]{48}$/);
    expect(gh.webhookUrl).toMatch(/^http:\/\/opsvorn\.test\/webhooks\/github\/vdt_[A-Za-z0-9_-]+$/);
  });

  it('accepts a correctly signed push and records its commits', async () => {
    const res = await deliver(h, gh, fixture('github', 'push'), { event: 'push', deliveryId: 'gh-push-1' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, event: 'push', produced: { commits: 1 } });
  });

  it('rejects a wrong signature, a missing signature and a non-sha256 prefix', async () => {
    const wrong = await deliver(h, gh, fixture('github', 'push'), { event: 'push', secret: 'not-the-secret' });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toMatch(/Signature mismatch/);
    const missing = await deliver(h, gh, fixture('github', 'push'), { event: 'push', secret: null });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error).toMatch(/Missing signature/);
    const sha1Only = await deliver(h, gh, fixture('github', 'push'), { event: 'push', headers: { 'x-hub-signature-256': undefined } });
    expect(sha1Only.statusCode).toBe(401);
    const body = JSON.stringify(fixture('github', 'push'));
    const tampered = await deliver(h, gh, body.replace('acme/checkout', 'acme/evil'), {
      event: 'push',
      headers: { 'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', gh.secret!).update(body).digest('hex')}` },
    });
    expect(tampered.statusCode).toBe(401);
  });

  it('answers pings and ignores events it does not use', async () => {
    const ping = await deliver(h, gh, fixture('github', 'ping'), { event: 'ping' });
    expect(ping.statusCode).toBe(200);
    const issues = await deliver(h, gh, { action: 'opened', issue: { number: 1 }, repository: { html_url: 'https://github.com/acme/checkout' } }, { event: 'issues' });
    expect(issues.statusCode).toBe(202);
    expect(issues.json().ignored).toMatch(/not used/);
    const deleted = await deliver(h, gh, fixture('github', 'push.tag_deleted'), { event: 'push' });
    expect(deleted.statusCode).toBe(202);
    expect(deleted.json().ignored).toMatch(/deleted/);
  });

  it('drops a redelivery with the same X-GitHub-Delivery id', async () => {
    const payload = fixture('github', 'pull_request.closed');
    const first = await deliver(h, gh, payload, { event: 'pull_request', deliveryId: 'gh-pr-1' });
    expect(first.statusCode).toBe(200);
    const again = await deliver(h, gh, payload, { event: 'pull_request', deliveryId: 'gh-pr-1' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ok: true, duplicate: true });
  });

  it('accepts form-encoded and gzip-compressed deliveries', async () => {
    const form = `payload=${encodeURIComponent(JSON.stringify(fixture('github', 'ping')))}`;
    const res = await deliver(h, gh, form, { event: 'ping', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(res.statusCode).toBe(200);
    const gz = await deliver(h, gh, fixture('github', 'release.published'), { event: 'release', gzip: true });
    expect(gz.statusCode).toBe(200);
    expect(gz.json().produced).toEqual({ releases: 1 });
  });

  it('rejects malformed JSON with 400 and oversized bodies with 413', async () => {
    const bad = await deliver(h, gh, '{"ref": ', { event: 'push' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/not valid JSON/);
    const big = await deliver(h, gh, `{"pad":"${'x'.repeat(5 * 1024 * 1024 + 10)}"}`, { event: 'push' });
    expect(big.statusCode).toBe(413);
  });

  it('returns 404 for unknown tokens and for a URL pasted into the wrong provider', async () => {
    const unknown = await h.send('POST', '/webhooks/github/vdt_doesnotexist', '{}', { key: null, headers: { 'content-type': 'application/json' } });
    expect(unknown.statusCode).toBe(404);
    const token = gh.path.split('/').pop()!;
    const crossed = await deliver(h, gh, fixture('github', 'ping'), { event: 'ping', path: `/webhooks/gitlab/${token}` });
    expect(crossed.statusCode).toBe(404);
  });

  it('keeps a delivery log with outcomes and counts, and never exposes the secret', async () => {
    const log = await deliveries(gh);
    const outcomes = log.map((d) => d.outcome);
    expect(outcomes).toContain('accepted');
    expect(outcomes).toContain('rejected');
    expect(outcomes).toContain('ignored');
    expect(outcomes).toContain('duplicate');
    const push = log.find((d) => d.deliveryId === 'gh-push-1')!;
    expect(push).toMatchObject({ event: 'push', status: 200, produced: { commits: 1 } });
    expect(log.find((d) => d.outcome === 'rejected' && d.status === 401)?.reason).toMatch(/Signature|Missing/);
    const integration = await h.api<DevtoolsIntegration>('GET', `/devtools/integrations/${gh.id}`);
    expect(integration.counts.accepted).toBeGreaterThanOrEqual(3);
    expect(integration.counts.duplicate).toBe(1);
    expect(integration.lastReceivedAt).not.toBeNull();
    const raw = JSON.stringify([log, integration, await h.api('GET', '/devtools/integrations')]);
    expect(raw).not.toContain(gh.secret!);
    expect(raw).not.toContain(gh.path.split('/').pop()!);
  });

  it('ignores deliveries while the integration is disabled', async () => {
    await h.api('PATCH', `/devtools/integrations/${gh.id}`, { enabled: false });
    const res = await deliver(h, gh, fixture('github', 'push'), { event: 'push' });
    expect(res.statusCode).toBe(202);
    expect(res.json().ignored).toMatch(/disabled/);
    await h.api('PATCH', `/devtools/integrations/${gh.id}`, { enabled: true });
  });
});

describe('GitLab (X-Gitlab-Token and signing tokens)', () => {
  it('checks the secret token header', async () => {
    const gl = await connect(h, 'gitlab');
    expect(gl.secret).toBeTruthy();
    const ok = await deliver(h, gl, fixture('gitlab', 'push'), { event: 'push' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().produced.commits).toBeGreaterThan(0);
    const wrong = await deliver(h, gl, fixture('gitlab', 'push'), { event: 'push', secret: 'wrong-token-123' });
    expect(wrong.statusCode).toBe(401);
    const missing = await deliver(h, gl, fixture('gitlab', 'push'), { event: 'push', secret: null });
    expect(missing.statusCode).toBe(401);
  });

  it('verifies Standard Webhooks signatures for whsec_ signing tokens', async () => {
    const signing = `whsec_${crypto.randomBytes(32).toString('base64')}`;
    const gl = await connect(h, 'gitlab', { secret: signing });
    const ok = await deliver(h, gl, fixture('gitlab', 'merge_request'), { event: 'merge_request' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().produced).toEqual({ pullRequests: 1 });
    const other = `whsec_${crypto.randomBytes(32).toString('base64')}`;
    const wrong = await deliver(h, gl, fixture('gitlab', 'merge_request'), { event: 'merge_request', secret: other });
    expect(wrong.statusCode).toBe(401);
    const stale = await deliver(h, gl, fixture('gitlab', 'merge_request'), { event: 'merge_request', now: Date.now() - 10 * 60_000 });
    expect(stale.statusCode).toBe(401);
    expect(stale.json().error).toMatch(/5 minutes/);
    const tokenOnly = await deliver(h, gl, fixture('gitlab', 'merge_request'), { event: 'merge_request', secret: null, headers: { 'x-gitlab-token': signing } });
    expect(tokenOnly.statusCode).toBe(401);
  });

  it('dedupes on Idempotency-Key', async () => {
    const gl = await connect(h, 'gitlab');
    const first = await deliver(h, gl, fixture('gitlab', 'release'), { event: 'release', deliveryId: 'gl-rel-1' });
    expect(first.statusCode).toBe(200);
    const again = await deliver(h, gl, fixture('gitlab', 'release'), { event: 'release', deliveryId: 'gl-rel-1' });
    expect(again.json()).toEqual({ ok: true, duplicate: true });
  });
});

describe('Bitbucket Cloud (X-Hub-Signature)', () => {
  it('accepts signed deliveries and rejects wrong, missing and SHA-1 signatures', async () => {
    const bb = await connect(h, 'bitbucket');
    expect(bb.secret).toMatch(/^[0-9a-f]{48}$/);
    expect(bb.webhookUrl).toMatch(/^http:\/\/opsvorn\.test\/webhooks\/bitbucket\/vdt_[A-Za-z0-9_-]+$/);
    const push = await deliver(h, bb, fixture('bitbucket', 'push'), { event: 'repo:push' });
    expect(push.statusCode).toBe(200);
    expect(push.json()).toMatchObject({ ok: true, event: 'repo:push', produced: { commits: 2 } });
    const pr = await deliver(h, bb, fixture('bitbucket', 'pullrequest_fulfilled'), { event: 'pullrequest:fulfilled' });
    expect(pr.json().produced).toEqual({ pullRequests: 1 });
    const status = await deliver(h, bb, fixture('bitbucket', 'commit_status'), { event: 'repo:commit_status_updated' });
    expect(status.json()).toMatchObject({ ok: true, event: 'repo:commit_status_updated.successful', produced: { pipelines: 1 } });

    const wrong = await deliver(h, bb, fixture('bitbucket', 'push'), { event: 'repo:push', secret: 'not-the-secret' });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toMatch(/Signature mismatch/);
    const missing = await deliver(h, bb, fixture('bitbucket', 'push'), { event: 'repo:push', secret: null });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error).toMatch(/Missing signature/);
    const body = JSON.stringify(fixture('bitbucket', 'push'));
    const sha1 = await deliver(h, bb, body, { event: 'repo:push', headers: { 'x-hub-signature': `sha1=${crypto.createHmac('sha1', bb.secret!).update(body).digest('hex')}` } });
    expect(sha1.statusCode).toBe(401);
  });

  it('drops a retry with the same X-Request-UUID and ignores events it does not use', async () => {
    const bb = await connect(h, 'bitbucket');
    const first = await deliver(h, bb, fixture('bitbucket', 'pullrequest_fulfilled'), { event: 'pullrequest:fulfilled', deliveryId: 'bb-request-1' });
    expect(first.statusCode).toBe(200);
    const retry = await deliver(h, bb, fixture('bitbucket', 'pullrequest_fulfilled'), { event: 'pullrequest:fulfilled', deliveryId: 'bb-request-1', headers: { 'x-attempt-number': '2' } });
    expect(retry.json()).toEqual({ ok: true, duplicate: true });
    const approved = await deliver(h, bb, fixture('bitbucket', 'pullrequest_fulfilled'), { event: 'pullrequest:approved' });
    expect(approved.statusCode).toBe(202);
    expect(approved.json().ignored).toMatch(/not used/);
  });
});

describe('Feature flag tools', () => {
  it('LaunchDarkly: X-LD-Signature HMAC with the pasted signing secret', async () => {
    const ld = await connect(h, 'launchdarkly', { secret: 'ld-signing-secret-0001' });
    const ok = await deliver(h, ld, fixture('launchdarkly', 'flag_updateOn'));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().produced).toEqual({ flags: 1 });
    const wrong = await deliver(h, ld, fixture('launchdarkly', 'flag_updateOn'), { secret: 'another-secret-0002' });
    expect(wrong.statusCode).toBe(401);
    const missing = await deliver(h, ld, fixture('launchdarkly', 'flag_updateOn'), { secret: null });
    expect(missing.statusCode).toBe(401);
    const env = await deliver(h, ld, fixture('launchdarkly', 'environment'));
    expect(env.statusCode).toBe(202);
    expect(env.json().ignored).toMatch(/flags only/);
  });

  it('LaunchDarkly without a pasted secret relies on the URL token', async () => {
    const ld = await connect(h, 'launchdarkly');
    expect(ld.secret).toBeNull();
    const res = await deliver(h, ld, { ...fixture('launchdarkly', 'flag_updateOn'), _id: 'unsigned-1' });
    expect(res.statusCode).toBe(200);
  });

  it('Unleash: the Authorization header must carry the secret (with or without Bearer)', async () => {
    const un = await connect(h, 'unleash');
    const ok = await deliver(h, un, fixture('unleash', 'feature-environment-enabled'));
    expect(ok.statusCode).toBe(200);
    const bearer = await deliver(h, un, { ...fixture('unleash', 'feature-environment-enabled'), id: 9001 }, { headers: { authorization: `Bearer ${un.secret}` } });
    expect(bearer.statusCode).toBe(200);
    const wrong = await deliver(h, un, fixture('unleash', 'feature-environment-enabled'), { secret: 'not-the-secret' });
    expect(wrong.statusCode).toBe(401);
    const missing = await deliver(h, un, fixture('unleash', 'feature-environment-enabled'), { secret: null });
    expect(missing.statusCode).toBe(401);
    const batch = await deliver(h, un, { version: 1, events: [fixture('unleash', 'feature-strategy-update'), { ...fixture('unleash', 'feature-environment-enabled'), id: 9002 }] });
    expect(batch.statusCode).toBe(200);
    expect(batch.json().produced).toEqual({ flags: 2 });
  });

  it('Flagsmith: X-Flagsmith-Signature HMAC with the generated secret', async () => {
    const fs = await connect(h, 'flagsmith');
    const ok = await deliver(h, fs, fixture('flagsmith', 'flag_updated'));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().produced).toEqual({ flags: 1 });
    const wrong = await deliver(h, fs, fixture('flagsmith', 'flag_updated'), { secret: 'not-the-secret' });
    expect(wrong.statusCode).toBe(401);
    const missing = await deliver(h, fs, fixture('flagsmith', 'flag_updated'), { secret: null });
    expect(missing.statusCode).toBe(401);
  });

  it('GrowthBook: X-GrowthBook-Signature hex HMAC with the pasted signing key', async () => {
    const gb = await connect(h, 'growthbook', { secret: 'ewhk_growthbook-signing-key-0001' });
    const ok = await deliver(h, gb, fixture('growthbook', 'feature.updated'));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ event: 'feature.updated', produced: { flags: 2 } });
    const wrong = await deliver(h, gb, fixture('growthbook', 'feature.updated'), { secret: 'ewhk_another-key' });
    expect(wrong.statusCode).toBe(401);
    const missing = await deliver(h, gb, fixture('growthbook', 'feature.updated'), { secret: null });
    expect(missing.statusCode).toBe(401);
    const test = await deliver(h, gb, { event: 'webhook.test', object: 'webhook', data: { object: { webhookId: 'ewh_1' } } });
    expect(test.statusCode).toBe(200);
    const experiment = await deliver(h, gb, { event: 'experiment.updated', object: 'experiment', data: { object: { id: 'exp_1' } } });
    expect(experiment.statusCode).toBe(202);
    expect(experiment.json().ignored).toMatch(/not feature changes/);
  });

  it('GrowthBook: Standard Webhooks headers when X-GrowthBook-Signature is absent', () => {
    const verify = adapterFor('growthbook')!.verify;
    const key = 'ewhk_growthbook-signing-key-0001';
    const body = Buffer.from(JSON.stringify(fixture('growthbook', 'feature.updated')));
    const now = Date.UTC(2024, 2, 14, 12);
    const ts = String(now / 1000);
    const sign = (k: Buffer | string) => `v1,${crypto.createHmac('sha256', k).update(`msg_1.${ts}.`).update(body).digest('base64')}`;
    const req = (sig: string) => ({ headers: { 'webhook-id': 'msg_1', 'webhook-timestamp': ts, 'webhook-signature': sig }, body, now });
    // GrowthBook signs with the key's own bytes; whsec_ secrets are base64 keys.
    expect(verify(req(sign(key)), key)).toEqual({ ok: true });
    const whsec = `whsec_${Buffer.from('standard-key-bytes').toString('base64')}`;
    expect(verify(req(sign(Buffer.from('standard-key-bytes'))), whsec)).toEqual({ ok: true });
    expect(verify(req(sign('ewhk_another-key')), key)).toMatchObject({ ok: false, reason: expect.stringMatching(/mismatch/) });
    expect(verify({ ...req(sign(key)), now: now + 600_000 }, key)).toMatchObject({ ok: false, reason: expect.stringMatching(/5 minutes/) });
  });

  it('ConfigCat: X-ConfigCat-Webhook-Signature-V1 over id, timestamp and body, within 5 minutes', async () => {
    // The example from ConfigCat's webhook documentation.
    const verify = adapterFor('configcat')!.verify;
    const doc = {
      headers: {
        'x-configcat-webhook-id': 'b616ca659d154a5fb907dd8475792eeb',
        'x-configcat-webhook-timestamp': '1669629035',
        'x-configcat-webhook-signature-v1': 'Ks3cYsu9Lslfo+hVxNC3oQWnsF9e5d73TI5t94D9DRA=',
      },
      body: Buffer.from('examplebody'),
      now: 1669629035_000,
    };
    const key = 'configcat_whsk_VN3juirnVh5pNvCKd81RYRYchxUX4j3NykbZG2fAy88=';
    expect(verify(doc, key)).toEqual({ ok: true });
    // Both signatures are sent while the key is being rotated.
    expect(verify({ ...doc, headers: { ...doc.headers, 'x-configcat-webhook-signature-v1': `bm9wZQ==,${doc.headers['x-configcat-webhook-signature-v1']}` } }, key)).toEqual({ ok: true });
    expect(verify({ ...doc, now: doc.now + 600_000 }, key)).toMatchObject({ ok: false, reason: expect.stringMatching(/5 minutes/) });
    expect(verify(doc, 'configcat_whsk_other').ok).toBe(false);

    const cc = await connect(h, 'configcat', { secret: 'configcat_whsk_opsvorn-test-0001' });
    const ok = await deliver(h, cc, fixture('configcat', 'changed'), { deliveryId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().produced).toEqual({ flags: 2 });
    const again = await deliver(h, cc, fixture('configcat', 'changed'), { deliveryId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' });
    expect(again.json()).toEqual({ ok: true, duplicate: true });
    const stale = await deliver(h, cc, fixture('configcat', 'changed'), { now: Date.now() - 10 * 60_000 });
    expect(stale.statusCode).toBe(401);
    expect(stale.json().error).toMatch(/5 minutes/);
    expect((await deliver(h, cc, fixture('configcat', 'changed'), { secret: 'configcat_whsk_other' })).statusCode).toBe(401);
    expect((await deliver(h, cc, fixture('configcat', 'changed'), { secret: null })).statusCode).toBe(401);
  });
});

describe('Split (unsigned)', () => {
  it('accepts unsigned changes on the URL token; a retried body is a duplicate', async () => {
    const sp = await connect(h, 'split');
    expect(sp.secret).toBeNull();
    const ok = await deliver(h, sp, fixture('split', 'killed'));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ event: 'split.killed', produced: { flags: 1 } });
    // Split retries a failed delivery once with the same body.
    expect((await deliver(h, sp, fixture('split', 'killed'))).json()).toEqual({ ok: true, duplicate: true });
    expect((await deliver(h, sp, fixture('split', 'updated'))).json()).toMatchObject({ event: 'split.updated', produced: { flags: 1 } });
    const segment = await deliver(h, sp, { ...fixture('split', 'updated'), type: 'segment', name: 'beta_testers' });
    expect(segment.statusCode).toBe(202);
    expect(segment.json().ignored).toMatch(/not feature flag changes/);
    expect((await deliver(h, sp, fixture('split', 'killed'), { path: sp.path.replace(/[^/]+$/, 'not-the-token') })).statusCode).toBe(404);
  });
});

describe('CI/CD and GitOps tools', () => {
  it('CircleCI: circleci-signature v1 HMAC, the documented example and future versions', async () => {
    const verify = adapterFor('circleci')!.verify;
    const doc = { headers: { 'circleci-signature': 'v1=734cc62f32841568f45715aeb9f4d7891324e6d948e4c6c60c0621cdac48623a' }, body: Buffer.from('hello world'), now: Date.now() };
    expect(verify(doc, 'secret')).toEqual({ ok: true });
    expect(verify({ ...doc, headers: { 'circleci-signature': `v2=0123abcd,${doc.headers['circleci-signature']}` } }, 'secret')).toEqual({ ok: true });
    expect(verify(doc, 'not-the-secret').ok).toBe(false);

    const cc = await connect(h, 'circleci');
    const wf = await deliver(h, cc, fixture('circleci', 'workflow-completed'), { event: 'workflow-completed' });
    expect(wf.statusCode).toBe(200);
    expect(wf.json()).toMatchObject({ event: 'workflow-completed', produced: { pipelines: 1 } });
    const job = await deliver(h, cc, fixture('circleci', 'job-completed'), { event: 'job-completed' });
    expect(job.json().produced).toMatchObject({ jobs: 1, deployments: 1 });
    // CircleCI retries carry the same event id.
    const again = await deliver(h, cc, fixture('circleci', 'workflow-completed'), { event: 'workflow-completed' });
    expect(again.json()).toEqual({ ok: true, duplicate: true });
    expect((await deliver(h, cc, fixture('circleci', 'workflow-completed'), { secret: 'not-the-secret' })).statusCode).toBe(401);
    expect((await deliver(h, cc, fixture('circleci', 'workflow-completed'), { secret: null })).statusCode).toBe(401);
  });

  it('Buildkite: X-Buildkite-Signature HMAC with a 5-minute window, or the plain X-Buildkite-Token', async () => {
    const bk = await connect(h, 'buildkite', { secret: 'buildkite-webhook-token-0001' });
    const build = await deliver(h, bk, fixture('buildkite', 'build.finished'), { event: 'build.finished' });
    expect(build.statusCode).toBe(200);
    expect(build.json()).toMatchObject({ event: 'build.finished', produced: { pipelines: 1 } });
    const job = await deliver(h, bk, fixture('buildkite', 'job.finished'), { event: 'job.finished' });
    expect(job.json().produced).toMatchObject({ jobs: 1, deployments: 1 });
    const token = await deliver(h, bk, fixture('buildkite', 'build.finished'), {
      event: 'build.finished',
      headers: { 'x-buildkite-signature': undefined, 'x-buildkite-token': 'buildkite-webhook-token-0001' },
    });
    expect(token.statusCode).toBe(200);
    const wrongToken = await deliver(h, bk, fixture('buildkite', 'build.finished'), { headers: { 'x-buildkite-signature': undefined, 'x-buildkite-token': 'nope' } });
    expect(wrongToken.statusCode).toBe(401);
    const stale = await deliver(h, bk, fixture('buildkite', 'build.finished'), { now: Date.now() - 10 * 60_000 });
    expect(stale.statusCode).toBe(401);
    expect(stale.json().error).toMatch(/5 minutes/);
    expect((await deliver(h, bk, fixture('buildkite', 'build.finished'), { secret: 'not-the-token' })).statusCode).toBe(401);
    expect((await deliver(h, bk, fixture('buildkite', 'build.finished'), { secret: null })).statusCode).toBe(401);
    const ping = await deliver(h, bk, { event: 'ping', service: { id: 'svc', provider: 'webhook' } }, { event: 'ping' });
    expect(ping.statusCode).toBe(200);
  });

  it('Jenkins: JSON notifications authenticated by the URL token; XML is refused with a hint', async () => {
    const jk = await connect(h, 'jenkins');
    expect(jk.secret).toBeNull();
    const run = await deliver(h, jk, fixture('jenkins', 'completed.multibranch'));
    expect(run.statusCode).toBe(200);
    expect(run.json()).toMatchObject({ event: 'completed', produced: { pipelines: 1 } });
    const deploy = await deliver(h, jk, fixture('jenkins', 'completed.deploy'));
    expect(deploy.json().produced).toEqual({ pipelines: 1, deployments: 1 });
    const xml = await deliver(h, jk, '<?xml version="1.0"?><job><name>main</name></job>', { headers: { 'content-type': 'application/xml' } });
    expect(xml.statusCode).toBe(400);
    expect(xml.json().error).toMatch(/Format to JSON/);
    const queued = await deliver(h, jk, { name: 'main', url: 'job/x/', build: { phase: 'QUEUED', number: 1 } });
    expect(queued.statusCode).toBe(202);
    expect(queued.json().ignored).toMatch(/scm\.url/);
  });

  it('Argo CD: the Authorization header carries the token, with or without Bearer', async () => {
    const argo = await connect(h, 'argocd');
    const ok = await deliver(h, argo, fixture('argocd', 'deployed'));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ event: 'deployed', produced: { deployments: 1 } });
    // Argo CD retries a failed notification with the same body.
    expect((await deliver(h, argo, fixture('argocd', 'deployed'))).json()).toEqual({ ok: true, duplicate: true });
    const raw = await deliver(h, argo, fixture('argocd', 'sync-running.multisource'), { headers: { authorization: argo.secret! } });
    expect(raw.statusCode).toBe(200);
    expect(raw.json().event).toBe('sync-running');
    expect((await deliver(h, argo, fixture('argocd', 'deployed'), { secret: 'not-the-token' })).statusCode).toBe(401);
    expect((await deliver(h, argo, fixture('argocd', 'deployed'), { secret: null })).statusCode).toBe(401);
    const noOperation = await deliver(h, argo, { app: 'checkout-prod', health: 'Healthy', syncStatus: 'Synced', phase: '' });
    expect(noOperation.statusCode).toBe(202);
  });

  it('Flux: X-Signature with any of the generic-hmac algorithms', async () => {
    const fx = await connect(h, 'flux');
    const ok = await deliver(h, fx, fixture('flux', 'kustomization.succeeded'));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ event: 'Kustomization/ReconciliationSucceeded', produced: { deployments: 1 } });
    const helm = fixture('flux', 'helmrelease.upgrade-succeeded');
    const sha512 = `sha512=${crypto.createHmac('sha512', fx.secret!).update(JSON.stringify(helm)).digest('hex')}`;
    const signed512 = await deliver(h, fx, helm, { headers: { 'x-signature': sha512 } });
    expect(signed512.statusCode).toBe(200);
    expect(signed512.json().event).toBe('HelmRelease/UpgradeSucceeded');
    const md5 = await deliver(h, fx, helm, { headers: { 'x-signature': 'md5=0123456789abcdef0123456789abcdef' } });
    expect(md5.statusCode).toBe(401);
    expect(md5.json().error).toMatch(/md5/);
    expect((await deliver(h, fx, helm, { secret: 'not-the-token' })).statusCode).toBe(401);
    expect((await deliver(h, fx, helm, { secret: null })).statusCode).toBe(401);
    const source = await deliver(h, fx, { ...fixture('flux', 'kustomization.succeeded'), involvedObject: { kind: 'GitRepository', namespace: 'flux-system', name: 'app' } });
    expect(source.statusCode).toBe(202);
    expect(source.json().ignored).toMatch(/only Kustomization and HelmRelease/);
    const artifact = await deliver(h, fx, { ...fixture('flux', 'kustomization.succeeded'), severity: 'error', reason: 'ArtifactFailed', message: 'source not found' });
    expect(artifact.statusCode).toBe(202);
  });
});

describe('send test event', () => {
  it('signs a sample with the stored secret and stores nothing', async () => {
    const gh = await connect(h, 'github', { config: { services: [{ match: 'acme/payments', service: 'payments' }] } });
    const before = await h.api<{ total: number }>('GET', '/devtools/deployments');
    const res = await h.api<{ ok: boolean; signatureChecked: boolean; produced: Record<string, number>; records: string[] }>('POST', `/devtools/integrations/${gh.id}/test`, {
      event: 'deployment_status',
    });
    expect(res).toMatchObject({ ok: true, signatureChecked: true, produced: { deployments: 1 } });
    expect(res.records.join('\n')).toMatch(/payments/);
    const after = await h.api<{ total: number }>('GET', '/devtools/deployments');
    expect(after.total).toBe(before.total);
    expect(await deliveries(gh)).toEqual([]);
    const unknown = await h.api<{ ok: boolean; status: number }>('POST', `/devtools/integrations/${gh.id}/test`, { event: 'nope' });
    expect(unknown).toMatchObject({ ok: false, status: 400 });
  });

  it('runs every sample event the providers list offers', async () => {
    const providers = await h.api<Array<{ id: string; available: boolean; secretMode: string; sampleEvents: string[] }>>('GET', '/devtools/providers');
    const available = providers.filter((p) => p.available);
    expect(available.map((p) => p.id)).toEqual(
      expect.arrayContaining(['github', 'gitlab', 'bitbucket', 'circleci', 'buildkite', 'jenkins', 'argocd', 'flux', 'launchdarkly', 'unleash', 'flagsmith', 'growthbook', 'configcat', 'split']),
    );
    for (const p of providers.filter((x) => !x.available)) expect(p.sampleEvents, p.id).toEqual([]);
    for (const p of available) {
      expect(p.sampleEvents.length, p.id).toBeGreaterThan(0);
      const c = await connect(h, p.id, p.secretMode === 'paste' ? { secret: `${p.id}-signing-secret-0003` } : {});
      expect(await h.api<{ ok: boolean; outcome: string }>('POST', `/devtools/integrations/${c.id}/test`, {}), p.id).toMatchObject({ ok: true, outcome: 'accepted' });
      for (const event of p.sampleEvents) {
        const res = await h.api<{ ok: boolean; event: string }>('POST', `/devtools/integrations/${c.id}/test`, { event });
        expect(res, `${p.id} ${event}`).toMatchObject({ ok: true });
      }
    }
  });
});
