// Provider normalizers on trimmed copies of the documented example payloads: each adapter turns a
// delivery into provider-neutral records (no database involved).
import { describe, expect, it } from 'vitest';
import type { Normalized } from '../src/telemetry/devtools/model';
import { adapterFor } from '../src/telemetry/devtools/providers';
import { argoStatus, DEGRADED_WINDOW_MS } from '../src/telemetry/devtools/providers/argocd';
import { bitbucketCiStatus, PIPELINES_NAME } from '../src/telemetry/devtools/providers/bitbucket';
import { buildkiteBuildStatus, buildkiteJobStatus } from '../src/telemetry/devtools/providers/buildkite';
import { circleciStatus } from '../src/telemetry/devtools/providers/circleci';
import { parseFluxRevision } from '../src/telemetry/devtools/providers/flux';
import { jenkinsStatus } from '../src/telemetry/devtools/providers/jenkins';
import { normalizeRepo } from '../src/telemetry/devtools/repo';
import { fixture } from './devtools-helpers';

const NOW = Date.parse('2024-03-14T12:00:00Z');

function normalize(provider: string, event: string | null, payload: unknown, headers: Record<string, string> = {}): Normalized {
  const adapter = adapterFor(provider)!;
  const body = Buffer.from(JSON.stringify(payload));
  const req = { headers: { 'content-type': 'application/json', ...headers }, body, now: NOW };
  const parsed = adapter.parse(req);
  const name = event ?? adapter.eventName(req, parsed);
  return adapter.normalize(parsed, name, req);
}

const gh = (event: string, name: string) => normalize('github', event, fixture('github', name));
const gl = (name: string) => normalize('gitlab', null, fixture('gitlab', name));

describe('GitHub', () => {
  it('push: commits, branch and default-branch flag', () => {
    const n = gh('push', 'push');
    expect(n.pushes).toHaveLength(1);
    expect(n.pushes[0]).toMatchObject({
      repoUrl: 'https://github.com/acme/checkout',
      branch: 'master',
      tag: null,
      defaultBranch: true,
      deleted: false,
      headSha: '6113728f27ae82c7b1a177c8d03f9e96e0adf246',
    });
    expect(n.pushes[0]!.commits).toEqual([
      expect.objectContaining({ sha: '6113728f27ae82c7b1a177c8d03f9e96e0adf246', author: 'sam-dev', authoredAt: Date.parse('2019-05-15T15:19:25Z'), files: ['README.md'] }),
    ]);
  });

  it('push: a deleted tag carries no commits', () => {
    const n = gh('push', 'push.tag_deleted');
    expect(n.pushes[0]).toMatchObject({ tag: 'simple-tag', branch: null, deleted: true, commits: [], headSha: null });
  });

  it('pull_request: closed without merging', () => {
    const n = gh('pull_request', 'pull_request.closed');
    expect(n.event).toBe('pull_request.closed');
    expect(n.pullRequests[0]).toMatchObject({
      number: 2,
      state: 'closed',
      mergedAt: null,
      mergeSha: null,
      headBranch: 'changes',
      baseBranch: 'master',
      labels: ['bug'],
      openedAt: Date.parse('2019-05-15T15:20:33Z'),
      closedAt: Date.parse('2019-05-15T15:21:18Z'),
    });
  });

  it('pull_request: merged with the merge commit', () => {
    const p = fixture('github', 'pull_request.closed');
    p.pull_request.merged = true;
    p.pull_request.merged_at = '2019-05-15T15:21:18Z';
    const n = normalize('github', 'pull_request', p);
    expect(n.pullRequests[0]).toMatchObject({ state: 'merged', mergedAt: Date.parse('2019-05-15T15:21:18Z'), mergeSha: 'c4295bd74fb0f4fda03689c3df3f2803b658fd85' });
  });

  it('deployment and deployment_status share the deployment id', () => {
    const created = gh('deployment', 'deployment');
    expect(created.deployments[0]).toMatchObject({
      externalId: 'github:deployment:145988746',
      status: 'pending',
      env: 'production',
      sha: 'f95f852bd8fca8fcc58a9a2d6c842781e32a215e',
      ref: 'master',
      author: 'sam-dev',
      serviceHints: ['checkout'],
      finishedAt: null,
    });
    const done = gh('deployment_status', 'deployment_status');
    expect(done.event).toBe('deployment_status.success');
    expect(done.deployments[0]).toMatchObject({
      externalId: 'github:deployment:145988746',
      status: 'success',
      startedAt: Date.parse('2019-05-15T15:20:53Z'),
      finishedAt: Date.parse('2019-05-15T15:20:55Z'),
    });
  });

  it('deployment_status: untracked states are ignored, failures and errors are failed', () => {
    const p = fixture('github', 'deployment_status');
    p.deployment_status.state = 'inactive';
    expect(normalize('github', 'deployment_status', p).ignored).toMatch(/not tracked/);
    p.deployment_status.state = 'error';
    expect(normalize('github', 'deployment_status', p).deployments[0]!.status).toBe('failed');
  });

  it('release: published releases only', () => {
    expect(gh('release', 'release.published').releases[0]).toMatchObject({ tag: '0.0.1', prerelease: false, author: 'sam-dev', publishedAt: Date.parse('2019-05-15T15:20:53Z') });
    const p = fixture('github', 'release.published');
    p.action = 'created';
    expect(normalize('github', 'release', p).ignored).toBeTruthy();
  });

  it('workflow_run: a completed run', () => {
    const n = gh('workflow_run', 'workflow_run.completed');
    expect(n.pipelines[0]).toMatchObject({
      runId: '289782451',
      number: 163,
      attempt: 1,
      status: 'success',
      branch: 'master',
      defaultBranch: true,
      trigger: 'repository_dispatch',
      sha: '3484a3fb816e0859fd6e1cea078d76385ff50625',
      queuedAt: Date.parse('2020-10-05T16:33:24Z'),
      startedAt: Date.parse('2020-10-05T16:33:49Z'),
      finishedAt: Date.parse('2020-10-05T16:33:49Z'),
      jobs: [],
    });
    expect(n.pipelines[0]!.pipeline).toBeTruthy();
  });

  it('workflow_run: conclusions map to CI statuses', () => {
    const p = fixture('github', 'workflow_run.completed');
    const status = (conclusion: string | null, s = 'completed') => {
      p.workflow_run.conclusion = conclusion;
      p.workflow_run.status = s;
      return normalize('github', 'workflow_run', p).pipelines[0]!.status;
    };
    expect(status('failure')).toBe('failed');
    expect(status('timed_out')).toBe('failed');
    expect(status('cancelled')).toBe('canceled');
    expect(status('skipped')).toBe('skipped');
    expect(status('action_required')).toBe('blocked');
    expect(status(null, 'in_progress')).toBe('running');
  });

  it('workflow_job: steps, runner and a partial run', () => {
    const ok = gh('workflow_job', 'workflow_job.completed.success').pipelines[0]!;
    expect(ok).toMatchObject({ runId: '2202229078', pipeline: 'CodeQL', partial: true, branch: 'main' });
    expect(ok.jobs[0]).toMatchObject({
      externalId: '289782451',
      name: 'linters',
      status: 'success',
      startedAt: Date.parse('2021-08-05T10:34:58Z'),
      finishedAt: Date.parse('2021-08-05T10:38:16Z'),
      queuedAt: Date.parse('2021-08-05T10:33:58Z'),
      runner: expect.any(String),
      failureReason: null,
    });
    expect(ok.jobs[0]!.steps).toHaveLength(8);
    const failed = gh('workflow_job', 'workflow_job.completed.failure').pipelines[0]!.jobs[0]!;
    expect(failed).toMatchObject({ status: 'failed', failureReason: 'failure' });
    expect(failed.steps.some((s) => s.status === 'failed')).toBe(true);
    const queued = gh('workflow_job', 'workflow_job.queued').pipelines[0]!.jobs[0]!;
    expect(queued).toMatchObject({ status: 'running', startedAt: null, finishedAt: null });
  });

  it('ping and unknown events', () => {
    expect(gh('ping', 'ping').ping).toBe(true);
    expect(normalize('github', 'star', { action: 'created' }).ignored).toMatch(/not used/);
  });
});

describe('GitLab', () => {
  it('Push Hook: commits on the default branch', () => {
    const n = gl('push');
    expect(n.pushes[0]).toMatchObject({ branch: 'master', defaultBranch: true, deleted: false, headSha: 'da1560886d4f094c3e6c9ef40349f7d38b5d27d7' });
    expect(n.pushes[0]!.commits).toHaveLength(2);
    // Added, modified and removed paths become the commit's changed files.
    expect(n.pushes[0]!.commits.map((c) => c.files)).toEqual([
      ['CHANGELOG', 'app/controller/application.rb'],
      ['CHANGELOG', 'app/controller/application.rb'],
    ]);
    expect(normalizeRepo(n.pushes[0]!.repoUrl)?.repo).toBe('acme/worker');
  });

  it('Tag Push Hook: a tag push', () => {
    const n = gl('tag_push');
    expect(n.event).toBe('tag_push');
    expect(n.pushes[0]).toMatchObject({ branch: null, tag: 'v1.0.0' });
  });

  it('Merge Request Hook: an opened merge request', () => {
    const n = gl('merge_request');
    expect(n.event).toBe('merge_request.open');
    expect(n.pullRequests[0]).toMatchObject({ number: 16, state: 'open', headSha: 'e59094b8de0f2f91abbe4760a52d9137260252d8', mergeSha: null });
    const p = fixture('gitlab', 'merge_request');
    p.object_attributes.action = 'merge';
    p.object_attributes.state = 'merged';
    p.object_attributes.merge_commit_sha = 'ab'.repeat(20);
    const merged = normalize('gitlab', null, p).pullRequests[0]!;
    expect(merged).toMatchObject({ state: 'merged', mergeSha: 'ab'.repeat(20) });
    expect(merged.mergedAt).not.toBeNull();
  });

  it('Pipeline Hook: the run with every job and stage', () => {
    const p = gl('pipeline').pipelines[0]!;
    expect(p).toMatchObject({ runId: '31', status: 'success', branch: 'master', sha: 'bcbb5ec396a2c0f828686f14fac9b80b780504f2', pipeline: '.gitlab-ci.yml' });
    expect(p.jobs.map((j) => [j.name, j.stage, j.status])).toEqual(
      expect.arrayContaining([
        ['production', 'deploy', 'skipped'],
        ['test-image', 'test', 'success'],
        ['test-build', 'test', 'failed'],
        ['build-image', 'build', 'success'],
        ['staging', 'deploy', 'running'],
      ]),
    );
    expect(p.jobs.find((j) => j.name === 'test-build')!.url).toMatch(/\/-\/jobs\/\d+$/);
  });

  it('Job Hook: a partial run for the job', () => {
    const p = gl('job').pipelines[0]!;
    expect(p).toMatchObject({ runId: '2366', partial: true, sha: '2293ada6b400935a1378653304eaf6221e0fdb8f' });
    expect(p.jobs[0]).toMatchObject({ externalId: '1977', name: 'test', status: 'running', startedAt: null });
  });

  it('Deployment Hook: status, environment and tier', () => {
    const d = gl('deployment').deployments[0]!;
    expect(d).toMatchObject({ status: 'success', env: 'staging', envFallback: 'staging', author: 'Ops Admin' });
    expect(d.externalId).toMatch(/^gitlab:deployment:30:15$/);
    expect(d.sha).toMatch(/^279484c0/);
    expect(d.finishedAt).toBe(Date.parse('2021-04-28T21:50:00.000+02:00'));
  });

  it('Release Hook: created releases', () => {
    expect(gl('release').releases[0]).toMatchObject({ tag: 'v1.1', sha: 'ee0a3fb31ac16e11b9dbb596ad16d4af654d08f8', publishedAt: Date.parse('2020-11-02T12:55:12.000Z') });
  });

  it('Feature Flag Hook: a flag toggle', () => {
    const f = gl('feature_flag').flags[0]!;
    expect(f.key).toBeTruthy();
    expect(['enabled', 'disabled']).toContain(f.action);
    expect(f.url).toMatch(/\/-\/feature_flags$/);
  });
});

const BB_MERGE = '9c1e2f7a4b3d8e6f0a1b2c3d4e5f6a7b8c9d0e1f';
const BB_FEATURE = '3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a';
const bb = (event: string | null, payload: unknown, headers: Record<string, string> = {}) => normalize('bitbucket', event, payload, headers);

describe('Bitbucket Cloud', () => {
  it('repo:push: the branch change with its commits, newest first', () => {
    const n = bb('repo:push', fixture('bitbucket', 'push'));
    expect(n.pushes).toHaveLength(1);
    expect(n.pushes[0]).toMatchObject({ repoUrl: 'https://bitbucket.org/acme/checkout', branch: 'main', tag: null, defaultBranch: true, deleted: false, headSha: BB_MERGE, pushedAt: NOW });
    expect(n.pushes[0]!.commits).toEqual([
      {
        sha: BB_MERGE,
        message: 'Merged in feature/fast-checkout (pull request #42)',
        author: 'Ada Lovelace',
        authoredAt: Date.parse('2024-03-14T11:58:30Z'),
        committedAt: Date.parse('2024-03-14T11:58:30Z'),
        url: `https://bitbucket.org/acme/checkout/commits/${BB_MERGE}`,
      },
      // Commits by authors without a Bitbucket account only carry the raw Git author.
      expect.objectContaining({ sha: BB_FEATURE, message: 'Cache shipping rates per cart', author: 'Grace Hopper' }),
    ]);
  });

  it('repo:push: tags, deleted branches and a branch created at an existing commit', () => {
    const p = fixture('bitbucket', 'push');
    const change = p.push.changes[0];
    const tag = { ...p, push: { changes: [{ ...change, old: null, created: true, commits: [], new: { type: 'annotated_tag', name: 'v1.4.0', target: change.new.target } }] } };
    expect(bb('repo:push', tag).pushes[0]).toMatchObject({ tag: 'v1.4.0', branch: null, defaultBranch: null, deleted: false, headSha: BB_MERGE, commits: [] });
    const deleted = { ...p, push: { changes: [{ ...change, new: null, closed: true, commits: [], old: { type: 'branch', name: 'feature/fast-checkout', target: change.old.target } }] } };
    expect(bb('repo:push', deleted).pushes[0]).toMatchObject({ branch: 'feature/fast-checkout', defaultBranch: false, deleted: true, headSha: null, commits: [] });
    const created = { ...p, push: { changes: [{ ...change, old: null, created: true, commits: [], new: { ...change.new, name: 'release/2024.03' } }] } };
    expect(bb('repo:push', created).pushes[0]).toMatchObject({ branch: 'release/2024.03', defaultBranch: false, commits: [expect.objectContaining({ sha: BB_MERGE })] });
  });

  it('pullrequest:fulfilled: merged at its last update, with abbreviated merge and head hashes', () => {
    const p = fixture('bitbucket', 'pullrequest_fulfilled');
    const merged = Date.parse(p.pullrequest.updated_on);
    expect(bb('pullrequest:fulfilled', p).pullRequests).toEqual([
      {
        repoUrl: 'https://bitbucket.org/acme/checkout',
        number: 42,
        title: 'Faster checkout',
        author: 'Grace Hopper',
        url: 'https://bitbucket.org/acme/checkout/pull-requests/42',
        state: 'merged',
        openedAt: Date.parse(p.pullrequest.created_on),
        mergedAt: merged,
        closedAt: merged,
        firstCommitAt: null,
        mergeSha: BB_MERGE.slice(0, 12),
        headSha: BB_FEATURE.slice(0, 12),
        headBranch: 'feature/fast-checkout',
        baseBranch: 'main',
        labels: [],
        commitCount: null,
      },
    ]);
  });

  it('pull requests: declined and draft pull requests; review events are ignored', () => {
    const p = fixture('bitbucket', 'pullrequest_fulfilled');
    const declined = bb('pullrequest:rejected', { ...p, pullrequest: { ...p.pullrequest, state: 'DECLINED', merge_commit: null } });
    expect(declined.pullRequests[0]).toMatchObject({ state: 'closed', mergedAt: null, closedAt: Date.parse(p.pullrequest.updated_on), mergeSha: null });
    const draft = bb('pullrequest:created', { ...p, pullrequest: { ...p.pullrequest, state: 'OPEN', draft: true, merge_commit: null } });
    expect(draft.pullRequests[0]).toMatchObject({ state: 'open', mergedAt: null, closedAt: null, labels: ['draft'] });
    const approved = bb('pullrequest:approved', p);
    expect(approved.pullRequests).toEqual([]);
    expect(approved.ignored).toMatch(/not used/);
  });

  it('repo:commit_status_updated: a Bitbucket Pipelines run', () => {
    const p = fixture('bitbucket', 'commit_status');
    const n = bb('repo:commit_status_updated', p);
    expect(n.event).toBe('repo:commit_status_updated.successful');
    expect(n.pipelines).toEqual([
      expect.objectContaining({
        repoUrl: 'https://bitbucket.org/acme/checkout',
        pipeline: PIPELINES_NAME,
        runId: 'pipelines:318',
        attempt: 1,
        number: 318,
        branch: 'main',
        defaultBranch: true,
        sha: BB_MERGE,
        status: 'success',
        queuedAt: Date.parse('2024-03-14T11:58:40Z'),
        startedAt: Date.parse('2024-03-14T11:58:40Z'),
        finishedAt: Date.parse('2024-03-14T12:01:52Z'),
        url: 'https://bitbucket.org/acme/checkout/addon/pipelines/home#!/results/318',
        author: 'Ada Lovelace',
        jobs: [],
      }),
    ]);
    // Without refname the branch comes from the Pipelines status name.
    const noRef = bb('repo:commit_status_updated', { ...p, commit_status: { ...p.commit_status, refname: undefined } });
    expect(noRef.pipelines[0]).toMatchObject({ branch: 'main', defaultBranch: true, runId: 'pipelines:318' });
  });

  it('build statuses from other tools: one run per status key and commit', () => {
    const p = fixture('bitbucket', 'commit_status');
    const status = (state: string) => ({
      ...p,
      commit_status: { ...p.commit_status, key: 'CHECKOUT-CI', name: 'checkout-ci #57', state, refname: undefined, url: 'https://jenkins.example.com/job/checkout-ci/57/' },
    });
    const running = bb('repo:commit_status_created', status('INPROGRESS'));
    expect(running.pipelines[0]).toMatchObject({ pipeline: 'checkout-ci', runId: `status:CHECKOUT-CI:${BB_MERGE.slice(0, 12)}`, number: 57, status: 'running', finishedAt: null, branch: null, defaultBranch: null });
    const failed = bb('repo:commit_status_updated', status('FAILED'));
    expect(failed.pipelines[0]).toMatchObject({ runId: running.pipelines[0]!.runId, status: 'failed', finishedAt: Date.parse('2024-03-14T12:01:52Z') });
    expect(['SUCCESSFUL', 'FAILED', 'STOPPED', 'INPROGRESS'].map(bitbucketCiStatus)).toEqual(['success', 'failed', 'canceled', 'running']);
  });

  it('names events from X-Event-Key, else from the payload shape', () => {
    expect(bb(null, fixture('bitbucket', 'push'), { 'x-event-key': 'repo:push' }).pushes).toHaveLength(1);
    expect(bb(null, fixture('bitbucket', 'push')).event).toBe('repo:push');
    expect(bb(null, fixture('bitbucket', 'pullrequest_fulfilled')).pullRequests[0]).toMatchObject({ state: 'merged' });
    expect(bb(null, fixture('bitbucket', 'commit_status')).pipelines).toHaveLength(1);
    expect(bb(null, fixture('bitbucket', 'push'), { 'x-event-key': 'issue:created' }).ignored).toMatch(/not used/);
  });
});

describe('Feature flag tools', () => {
  it('LaunchDarkly: a flag turned on in one environment', () => {
    const n = normalize('launchdarkly', null, fixture('launchdarkly', 'flag_updateOn'));
    expect(n.event).toBe('flag.updateOn');
    expect(n.flags).toEqual([
      expect.objectContaining({
        externalId: '65f1c2d3e4f5a6b7c8d9e0f1',
        key: 'new-checkout',
        name: 'New checkout',
        project: 'shop',
        env: 'production',
        action: 'turned on',
        enabled: true,
        author: 'Ana Ops',
        url: 'https://app.launchdarkly.com/shop/production/features/new-checkout',
        summary: 'Ana Ops turned on the flag New checkout in Production',
        ts: 1710346800000,
      }),
    ]);
    expect(n.flags[0]!.serviceHints).toEqual(expect.arrayContaining(['checkout', 'shop']));
  });

  it('LaunchDarkly: non-flag entries and no-op toggles are ignored', () => {
    expect(normalize('launchdarkly', null, fixture('launchdarkly', 'environment')).ignored).toMatch(/flags only/);
    const p = fixture('launchdarkly', 'flag_updateOn');
    p.previousVersion.environments.production.on = true;
    expect(normalize('launchdarkly', null, p).ignored).toBeTruthy();
  });

  it('Unleash: enabled flags and strategy changes with rollout', () => {
    const on = normalize('unleash', null, fixture('unleash', 'feature-environment-enabled')).flags[0]!;
    expect(on).toMatchObject({ key: 'search.semantic-ranking', env: 'production', enabled: true, action: 'enabled', author: 'ana.ops', serviceHints: ['search'] });
    expect(on.tags).toEqual(['service:search', 'simple:q1-launch']);
    const rollout = normalize('unleash', null, fixture('unleash', 'feature-strategy-update')).flags[0]!;
    expect(rollout.summary).toMatch(/rollout 50%/);
    expect(rollout.enabled).toBeNull();
  });

  it('Unleash: a body template wrapping the event as JSON', () => {
    const e = fixture('unleash', 'feature-environment-enabled');
    const n = normalize('unleash', null, { event: e.type, createdBy: e.createdBy, json: e });
    expect(n.flags[0]).toMatchObject({ key: 'search.semantic-ranking', enabled: true });
  });

  it('Unleash: a simple tag whose value is service:<name> names the service', () => {
    const e = fixture('unleash', 'feature-environment-enabled');
    e.tags = [{ type: 'simple', value: 'service:checkout' }, { type: 'simple', value: 'q1-launch' }];
    expect(normalize('unleash', null, e).flags[0]!.serviceHints).toEqual(['checkout']);
  });

  it('Flagsmith: a flag enabled with a changed value', () => {
    const f = normalize('flagsmith', null, fixture('flagsmith', 'flag_updated')).flags[0]!;
    expect(f).toMatchObject({ key: 'butter_bar', env: 'Development', kind: 'config', action: 'enabled', enabled: true, project: 'checkout', author: 'ana' });
    expect(f.serviceHints).toEqual(['checkout']);
  });

  it('GrowthBook: one change per environment that changed, with the service tag and project as hints', () => {
    const n = normalize('growthbook', null, fixture('growthbook', 'feature.updated'));
    expect(n.flags.map((f) => [f.env, f.action, f.enabled])).toEqual([
      ['production', 'enabled', true],
      ['staging', 'changed the rules of', true],
    ]);
    expect(n.flags[0]).toMatchObject({ key: 'new-checkout', kind: 'feature_flag', project: 'prj_payments', author: 'Sam Dev', ts: 1710417600000, summary: 'Sam Dev enabled new-checkout in production' });
    expect(n.flags[0]!.serviceHints).toEqual(['checkout', 'prj_payments']);
    expect(n.flags[0]!.tags).toEqual(['service:checkout', 'team:payments']);
    expect(new Set(n.flags.map((f) => f.externalId)).size).toBe(2);
  });

  it('GrowthBook: the raw payload type (data.current and data.previous)', () => {
    const e = fixture('growthbook', 'feature.updated');
    const data = e.data as { object: Record<string, unknown>; previous_attributes: Record<string, unknown> };
    e.data = { current: data.object, previous: { ...data.object, ...data.previous_attributes } };
    expect(normalize('growthbook', null, e).flags.map((f) => [f.env, f.action])).toEqual([
      ['production', 'enabled'],
      ['staging', 'changed the rules of'],
    ]);
  });

  it('GrowthBook: created JSON features are configs; archiving and default values are one change', () => {
    const created = normalize('growthbook', null, fixture('growthbook', 'feature.created')).flags;
    expect(created).toEqual([expect.objectContaining({ key: 'pricing-config', kind: 'config', action: 'created', env: null, author: 'GrowthBook API' })]);
    const e = fixture('growthbook', 'feature.updated');
    (e.data as Record<string, unknown>).previous_attributes = { archived: true };
    expect(normalize('growthbook', null, e).flags.map((f) => [f.env, f.action])).toEqual([[null, 'unarchived']]);
    (e.data as Record<string, unknown>).previous_attributes = { defaultValue: 'true' };
    expect(normalize('growthbook', null, e).flags.map((f) => [f.env, f.action])).toEqual([[null, 'changed the default value of']]);
    (e.data as Record<string, unknown>).previous_attributes = { description: 'old' };
    expect(normalize('growthbook', null, e).flags.map((f) => [f.env, f.action, f.enabled])).toEqual([
      ['production', 'updated', true],
      ['staging', 'updated', true],
    ]);
  });

  it('ConfigCat: one record per changed setting; boolean flips are enables and disables', () => {
    const headers = { 'x-configcat-webhook-id': 'b616ca659d154a5fb907dd8475792eeb', 'x-configcat-webhook-timestamp': '1710417500' };
    const n = normalize('configcat', null, fixture('configcat', 'changed'), headers);
    expect(n.event).toBe('config.changed');
    expect(n.flags.map((f) => [f.key, f.action, f.enabled])).toEqual([
      ['newCheckout', 'enabled', true],
      ['retryLimit', 'changed', null],
    ]);
    expect(n.flags[0]).toMatchObject({ externalId: 'b616ca659d154a5fb907dd8475792eeb:0', env: 'Production', project: 'Main Config', ts: 1710417500_000, author: 'Sam Dev (sam@acme.test)' });
    expect(n.flags[0]!.serviceHints).toEqual(['checkout', 'Main Config']);
    expect(n.flags[1]!.summary).toBe('Sam Dev (sam@acme.test) changed retryLimit in Production (3 → 5)');
    const e = fixture('configcat', 'changed');
    e.changeDetails = [{ settingKey: 'newCheckout', event: 'changed', details: '\r\nnewCheckout: true ➔ false' }, { settingKey: 'legacyPricing', event: 'deleted', details: '' }];
    expect(normalize('configcat', null, e, headers).flags.map((f) => [f.key, f.action, f.enabled])).toEqual([
      ['newCheckout', 'disabled', false],
      ['legacyPricing', 'deleted', null],
    ]);
    delete e.changeDetails;
    expect(normalize('configcat', null, e, headers).flags).toEqual([expect.objectContaining({ kind: 'config', key: 'Main Config', action: 'changed' })]);
  });

  it('Split: kills and restores from the description or the killed flag of the definitions', () => {
    const n = normalize('split', null, fixture('split', 'killed'));
    expect(n.event).toBe('split.killed');
    expect(n.flags).toEqual([
      {
        externalId: 'Production:new_checkout:1710417540123',
        ts: 1710417540123,
        kind: 'feature_flag',
        project: null,
        key: 'new_checkout',
        name: 'new_checkout',
        env: 'Production',
        serviceHints: ['new_checkout'],
        action: 'killed',
        summary: 'Killed new_checkout in environment Production',
        author: 'Dana Lee',
        url: expect.stringMatching(/^https:\/\/app\.split\.io\/.*\/splits\/new_checkout\//),
        enabled: false,
        tags: ['traffic_type:user'],
      },
    ]);
    const e = fixture('split', 'killed');
    const prev = e.previous as Record<string, unknown>;
    delete e.description;
    expect(normalize('split', null, e).flags.map((f) => [f.action, f.enabled, f.summary])).toEqual([['killed', false, 'Dana Lee killed new_checkout in Production']]);
    [e.definition, prev.definition] = [prev.definition, e.definition];
    expect(normalize('split', null, e).event).toBe('split.restored');
    expect(normalize('split', null, { ...e, comment: 'error rate back to normal' }).flags.map((f) => [f.action, f.enabled, f.summary])).toEqual([
      ['restored', true, 'Dana Lee restored new_checkout in Production (error rate back to normal)'],
    ]);
    expect(normalize('split', null, { ...e, definition: '' }).flags.map((f) => f.action)).toEqual(['deleted']);
    expect(normalize('split', null, { ...e, previous: null }).flags.map((f) => [f.action, f.enabled])).toEqual([['created', null]]);
    expect(normalize('split', null, { ...e, description: 'Deleted new_checkout from environment Production' }).event).toBe('split.deleted');
  });

  it('Split: other changes, text definitions, times in seconds and non-flag objects', () => {
    const n = normalize('split', null, fixture('split', 'updated'));
    expect(n.event).toBe('split.updated');
    expect(n.flags).toEqual([
      expect.objectContaining({ externalId: 'Staging:pricing_v2:1710417600456', key: 'pricing_v2', env: 'Staging', action: 'changed', enabled: null, tags: [], summary: 'Sam Dev changed pricing_v2 in Staging: Ramped to 50%' }),
    ]);
    const e = fixture('split', 'updated');
    delete e.changeNumber;
    e.time = 1710417600;
    expect(normalize('split', null, e).flags.map((f) => [f.ts, f.externalId])).toEqual([[1710417600_000, 'Staging:pricing_v2:1710417600000']]);
    const segment = normalize('split', null, { ...e, type: 'segment', name: 'beta_testers' });
    expect(segment.event).toBe('segment.changed');
    expect(segment.flags).toEqual([]);
    expect(segment.ignored).toMatch(/not feature flag changes/);
    expect(normalize('split', null, { ...e, name: '' }).ignored).toMatch(/no feature flag name/);
  });
});

describe('CircleCI', () => {
  const workflowUrl = 'https://app.circleci.com/pipelines/github/acme/checkout/130/workflows/fda08377-fe7e-46b1-8992-3a7aaecac9c3';

  it('workflow-completed: one pipeline run with the commit, branch and timing', () => {
    const n = normalize('circleci', null, fixture('circleci', 'workflow-completed'));
    expect(n.pipelines).toEqual([
      expect.objectContaining({
        repoUrl: 'https://github.com/acme/checkout',
        pipeline: 'build-test-deploy',
        runId: 'fda08377-fe7e-46b1-8992-3a7aaecac9c3',
        number: 130,
        branch: 'main',
        sha: '1dc6aa69429bff4806ad6afe58d3d8f57e25973e',
        status: 'success',
        startedAt: Date.parse('2024-03-14T11:49:03.616Z'),
        finishedAt: Date.parse('2024-03-14T11:54:34.170Z'),
        url: workflowUrl,
        author: 'Sam Dev',
        commitMessage: 'Retry card authorization on timeouts',
        defaultBranch: true,
        jobs: [],
      }),
    ]);
    expect(n.deployments).toEqual([]);
  });

  it('job-completed: a job update, plus a deployment when the job deploys', () => {
    const n = normalize('circleci', null, fixture('circleci', 'job-completed'));
    expect(n.pipelines[0]).toMatchObject({ partial: true, runId: 'fda08377-fe7e-46b1-8992-3a7aaecac9c3' });
    expect(n.pipelines[0]!.jobs).toEqual([expect.objectContaining({ name: 'deploy-production', status: 'success', url: `${workflowUrl}/jobs/136` })]);
    expect(n.deployments).toEqual([
      expect.objectContaining({
        externalId: 'circleci:job:9c3b1f0e-2a7d-4c55-8e0f-6b1d2e3f4a5b',
        repoUrl: 'https://github.com/acme/checkout',
        serviceHints: ['checkout'],
        env: 'production',
        sha: '1dc6aa69429bff4806ad6afe58d3d8f57e25973e',
        ref: 'main',
        status: 'success',
        startedAt: Date.parse('2024-03-14T11:52:28.841Z'),
        finishedAt: Date.parse('2024-03-14T11:54:34.170Z'),
      }),
    ]);
    const e = fixture('circleci', 'job-completed');
    (e.job as Record<string, unknown>).name = 'unit-tests';
    expect(normalize('circleci', null, e).deployments).toEqual([]);
  });

  it('GitLab and GitHub App projects carry the commit in trigger_parameters', () => {
    const e = fixture('circleci', 'workflow-completed');
    const pipeline = e.pipeline as Record<string, unknown>;
    delete pipeline.vcs;
    pipeline.trigger_parameters = {
      gitlab: { web_url: 'https://gitlab.com/acme/worker', checkout_sha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', branch: 'main', commit_title: 'Fix the worker', commit_author_name: 'Ana' },
    };
    expect(normalize('circleci', null, e).pipelines[0]).toMatchObject({ repoUrl: 'https://gitlab.com/acme/worker', sha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', branch: 'main', author: 'Ana' });
  });

  it('maps workflow and job statuses', () => {
    expect(['success', 'failed', 'error', 'failing', 'canceled', 'unauthorized', 'not_run', 'on_hold', 'running'].map(circleciStatus)).toEqual([
      'success',
      'failed',
      'failed',
      'failed',
      'canceled',
      'failed',
      'skipped',
      'blocked',
      'running',
    ]);
  });
});

describe('Buildkite', () => {
  it('build.finished: the run with its commit and default-branch flag from the pipeline', () => {
    const n = normalize('buildkite', null, fixture('buildkite', 'build.finished'));
    expect(n.event).toBe('build.finished');
    expect(n.pipelines).toEqual([
      expect.objectContaining({
        repoUrl: 'git@github.com:acme/checkout.git',
        pipeline: 'Checkout',
        number: 1514,
        status: 'failed',
        branch: 'main',
        defaultBranch: true,
        sha: 'a2b4c6d8e0f1a3b5c7d9e1f3a5b7c9d1e3f5a7b9',
        commitMessage: 'Bump payment SDK',
        author: 'Sam Dev',
        startedAt: Date.parse('2024-03-14T11:40:05.000Z'),
        finishedAt: Date.parse('2024-03-14T11:47:10.000Z'),
        url: 'https://buildkite.com/acme/checkout/builds/1514',
      }),
    ]);
  });

  it('job.finished: the job, and a deployment named by the build environment', () => {
    const n = normalize('buildkite', null, fixture('buildkite', 'job.finished'));
    expect(n.pipelines[0]).toMatchObject({ partial: true, status: 'running', finishedAt: null });
    expect(n.pipelines[0]!.jobs).toEqual([
      expect.objectContaining({ name: ':rocket: Deploy', status: 'failed', failureReason: 'exit status 2', runner: 'ci-agent-7', allowFailure: false, queuedAt: Date.parse('2024-03-14T11:44:01.000Z') }),
    ]);
    expect(n.deployments).toEqual([
      expect.objectContaining({
        externalId: 'buildkite:job:0189e2b5-7a8b-4c9d-8e0f-1a2b3c4d5e6f',
        service: 'checkout',
        env: 'production',
        version: '2024.03.14-1',
        status: 'failed',
        ref: 'main',
        url: 'https://buildkite.com/acme/checkout/builds/1514#0189e2b5-7a8b-4c9d-8e0f-1a2b3c4d5e6f',
      }),
    ]);
  });

  it('soft failures are allowed failures; wait steps and non-deploy jobs produce no deployment', () => {
    const e = fixture('buildkite', 'job.finished');
    const job = e.job as Record<string, unknown>;
    job.soft_failed = true;
    expect(normalize('buildkite', null, e).pipelines[0]!.jobs[0]!.allowFailure).toBe(true);
    job.name = 'Unit tests';
    job.step_key = 'unit';
    expect(normalize('buildkite', null, e).deployments).toEqual([]);
    job.type = 'waiter';
    expect(normalize('buildkite', null, e).ignored).toMatch(/Wait steps/);
  });

  it('maps build and job states', () => {
    expect(['passed', 'failed', 'canceled', 'skipped', 'blocked', 'running', 'scheduled'].map(buildkiteBuildStatus)).toEqual(['success', 'failed', 'canceled', 'skipped', 'blocked', 'running', 'running']);
    expect(['passed', 'timed_out', 'expired', 'broken', 'blocked', 'waiting'].map(buildkiteJobStatus)).toEqual(['success', 'failed', 'failed', 'skipped', 'blocked', 'running']);
  });
});

describe('Jenkins', () => {
  it('a multibranch build reports the pipeline (not one job per branch), timed from the duration', () => {
    const n = normalize('jenkins', null, fixture('jenkins', 'completed.multibranch'));
    expect(n.event).toBe('completed');
    expect(n.pipelines).toEqual([
      expect.objectContaining({
        repoUrl: 'https://github.com/acme/checkout.git',
        pipeline: 'payments/checkout',
        runId: 'payments/checkout/main#57',
        number: 57,
        branch: 'main',
        sha: 'c3d5e7f9a1b3c5d7e9f1a3b5c7d9e1f3a5b7c9d1',
        status: 'failed',
        startedAt: 1710417000000 - 185000,
        finishedAt: 1710417000000,
        url: 'https://jenkins.acme.test/job/payments/job/checkout/job/main/57/',
        author: 'sam',
        defaultBranch: true,
      }),
    ]);
    expect(n.deployments).toEqual([]);
  });

  it('a deploy job is a deployment with its parameters', () => {
    const n = normalize('jenkins', null, fixture('jenkins', 'completed.deploy'));
    expect(n.pipelines[0]).toMatchObject({ pipeline: 'deploy-checkout-prod', branch: 'main', status: 'success' });
    expect(n.deployments).toEqual([
      expect.objectContaining({
        externalId: 'jenkins:deploy-checkout-prod#312',
        repoUrl: 'git@github.com:acme/checkout.git',
        serviceHints: ['checkout'],
        env: 'prod',
        version: '1.42.0',
        status: 'success',
        startedAt: 1710417600000 - 95000,
        finishedAt: 1710417600000,
      }),
    ]);
  });

  it('a started build is running; the pull request comes from CHANGE_ID', () => {
    const e = fixture('jenkins', 'completed.multibranch');
    const build = e.build as Record<string, unknown>;
    Object.assign(build, { phase: 'STARTED', duration: 0, status: undefined, parameters: { CHANGE_ID: '42' } });
    const n = normalize('jenkins', null, e);
    expect(n.event).toBe('started');
    expect(n.pipelines[0]).toMatchObject({ status: 'running', startedAt: 1710417000000, finishedAt: null, prNumber: 42 });
  });

  it('reads the service, environment and version from OPSVORN_* parameters', () => {
    const run = (parameters: Record<string, string>) => {
      const e = fixture('jenkins', 'completed.deploy');
      Object.assign(e.build as object, { parameters });
      return normalize('jenkins', null, e).deployments[0];
    };
    const wanted = { service: 'cart', env: 'staging', version: '7' };
    expect(run({ OPSVORN_SERVICE: 'cart', OPSVORN_ENV: 'staging', OPSVORN_VERSION: '7' })).toMatchObject(wanted);
  });

  it('maps build results', () => {
    expect(['SUCCESS', 'UNSTABLE', 'FAILURE', 'ABORTED', 'NOT_BUILT', undefined].map(jenkinsStatus)).toEqual(['success', 'failed', 'failed', 'canceled', 'skipped', 'running']);
  });
});

describe('Argo CD', () => {
  it('deployed: the synced revision, the image tag as version and the app as service hint', () => {
    const n = normalize('argocd', null, fixture('argocd', 'deployed'));
    expect(n.event).toBe('deployed');
    expect(n.deployments).toEqual([
      expect.objectContaining({
        externalId: 'argocd:argocd/checkout-prod:e1f3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9:2024-03-14T11:58:10Z',
        repoUrl: 'https://github.com/acme/checkout.git',
        service: null,
        serviceHints: ['checkout-prod', 'checkout'],
        env: 'prod',
        envFallback: 'checkout',
        version: '1.43.0',
        sha: 'e1f3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9',
        status: 'success',
        startedAt: Date.parse('2024-03-14T11:58:10Z'),
        finishedAt: Date.parse('2024-03-14T11:59:40Z'),
        url: 'https://argocd.acme.test/applications/checkout-prod',
        author: 'Argo CD automated sync',
        labels: ['project:payments'],
      }),
    ]);
  });

  it('multi-source apps take the Git source revision; annotations name the service and environment', () => {
    const n = normalize('argocd', null, fixture('argocd', 'sync-running.multisource'));
    expect(n.event).toBe('sync-running');
    expect(n.deployments[0]).toMatchObject({
      repoUrl: 'git@github.com:acme/payments-config.git',
      sha: 'f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0',
      service: 'payments-api',
      env: 'staging',
      version: '7.0.3',
      status: 'running',
      finishedAt: null,
      author: 'sam@acme.test',
    });
  });

  it('a degraded app fails its last sync, unless that sync is more than an hour old', () => {
    const e = fixture('argocd', 'deployed');
    e.health = 'Degraded';
    e.finishedAt = new Date(NOW - 10 * 60_000).toISOString();
    const n = normalize('argocd', null, e);
    expect(n.event).toBe('health-degraded');
    expect(n.deployments[0]).toMatchObject({ status: 'failed', eventAt: NOW, externalId: expect.stringContaining(':2024-03-14T11:58:10Z') });
    e.finishedAt = new Date(NOW - DEGRADED_WINDOW_MS - 60_000).toISOString();
    expect(normalize('argocd', null, e).ignored).toMatch(/more than an hour/);
  });

  it('maps operation phases and health', () => {
    expect(argoStatus('Running', 'Progressing')).toEqual({ status: 'running', event: 'sync-running' });
    expect(argoStatus('Terminating', null).status).toBe('canceled');
    expect(argoStatus('Failed', 'Healthy').status).toBe('failed');
    expect(argoStatus('Error', null).status).toBe('failed');
    expect(argoStatus('Succeeded', 'Progressing')).toEqual({ status: 'running', event: 'sync-succeeded' });
    expect(argoStatus('Succeeded', 'Healthy')).toEqual({ status: 'success', event: 'deployed' });
    expect(argoStatus(null, 'Healthy')).toEqual({ status: null, event: 'app-updated' });
  });
});

describe('Flux', () => {
  it('a Kustomization reconciliation is a deployment of the Git revision', () => {
    const n = normalize('flux', null, fixture('flux', 'kustomization.succeeded'));
    expect(n.event).toBe('Kustomization/ReconciliationSucceeded');
    expect(n.deployments).toEqual([
      expect.objectContaining({
        externalId: 'flux:Kustomization/flux-system/checkout-prod:main@sha1:b1d3f5a7c9e1b3d5f7a9c1e3b5d7f9a1c3e5b7d9',
        repoUrl: 'https://github.com/acme/checkout',
        serviceHints: ['checkout-prod', 'checkout'],
        env: 'production',
        envFallback: 'flux-system',
        sha: 'b1d3f5a7c9e1b3d5f7a9c1e3b5d7f9a1c3e5b7d9',
        ref: 'main',
        version: null,
        status: 'success',
        finishedAt: Date.parse('2024-03-14T12:00:00Z'),
        author: 'kustomize-controller',
      }),
    ]);
  });

  it('a HelmRelease upgrade carries the chart, app version and cluster; its failure updates the same rollout', () => {
    const ok = normalize('flux', null, fixture('flux', 'helmrelease.upgrade-succeeded')).deployments[0]!;
    expect(ok).toMatchObject({
      externalId: 'flux:HelmRelease/payments/payments-api:3.2.1:sha256:4e1c2b3a',
      serviceHints: ['payments-api'],
      version: '7.0.3',
      env: 'prod',
      envFallback: 'payments',
      status: 'success',
      labels: ['cluster:prod-eu-1'],
      rollback: false,
      meta: expect.objectContaining({ chart: 'payments-api', chartVersion: '3.2.1' }),
    });
    const failed = normalize('flux', null, fixture('flux', 'helmrelease.upgrade-failed')).deployments[0]!;
    expect(failed).toMatchObject({ externalId: ok.externalId, status: 'failed' });
    const e = fixture('flux', 'helmrelease.upgrade-succeeded');
    Object.assign(e, { reason: 'RollbackSucceeded', action: 'rollback', message: 'Helm rollback to previous release payments/payments-api.v13 with chart payments-api@3.2.0 succeeded' });
    (e.metadata as Record<string, unknown>)['helm.toolkit.fluxcd.io/revision'] = '3.2.0';
    const rollback = normalize('flux', null, e).deployments[0]!;
    expect(rollback).toMatchObject({ rollback: true, status: 'success' });
    expect(rollback.externalId).toMatch(/:rollback:/);
  });

  it('progressing is running; other events are not deployments', () => {
    const e = fixture('flux', 'kustomization.succeeded');
    Object.assign(e, { reason: 'Progressing', message: 'Reconciliation in progress' });
    expect(normalize('flux', null, e).deployments[0]).toMatchObject({ status: 'running', finishedAt: null });
    Object.assign(e, { severity: 'error', reason: 'DependencyNotReady' });
    expect(normalize('flux', null, e).ignored).toBeTruthy();
    Object.assign(e, { severity: 'info', reason: 'UninstallSucceeded' });
    expect(normalize('flux', null, e).ignored).toBeTruthy();
    Object.assign(e, { severity: 'error', reason: 'BuildFailed' });
    expect(normalize('flux', null, e).deployments[0]!.status).toBe('failed');
  });

  it('parses Git, legacy, OCI and chart revisions', () => {
    const sha = 'b1d3f5a7c9e1b3d5f7a9c1e3b5d7f9a1c3e5b7d9';
    expect(parseFluxRevision(`main@sha1:${sha}`)).toEqual({ ref: 'main', sha, version: null });
    expect(parseFluxRevision(`refs/tags/v1.2.0@sha1:${sha}`)).toEqual({ ref: 'v1.2.0', sha, version: null });
    expect(parseFluxRevision(`main/${sha}`)).toEqual({ ref: 'main', sha, version: null });
    expect(parseFluxRevision('v1.4.0@sha256:0123abcd')).toEqual({ ref: null, sha: null, version: 'v1.4.0' });
    expect(parseFluxRevision('latest@sha256:0123abcd')).toEqual({ ref: null, sha: null, version: null });
    expect(parseFluxRevision(sha)).toEqual({ ref: null, sha, version: null });
    expect(parseFluxRevision('6.5.4+0123abcd')).toEqual({ ref: null, sha: null, version: '6.5.4' });
    expect(parseFluxRevision(null)).toEqual({ ref: null, sha: null, version: null });
  });
});

describe('repository URLs', () => {
  it('normalizes remotes and web URLs to one key', () => {
    for (const url of ['https://github.com/Acme/Checkout', 'git@github.com:acme/checkout.git', 'ssh://git@github.com/acme/checkout.git', 'https://github.com/acme/checkout/pull/4']) {
      expect(normalizeRepo(url)?.repo, url).toBe('acme/checkout');
    }
    expect(normalizeRepo('https://gitlab.com/acme/platform/worker/-/merge_requests/3')).toMatchObject({ repo: 'acme/platform/worker', url: 'https://gitlab.com/acme/platform/worker' });
    expect(normalizeRepo('http://10.126.0.2:3000/acme/worker')).toMatchObject({ repo: 'acme/worker', url: 'http://10.126.0.2:3000/acme/worker' });
    expect(normalizeRepo('ssh://git@gitlab.example.com:2222/acme/worker.git')?.url).toBe('https://gitlab.example.com/acme/worker');
    expect(normalizeRepo('nonsense')).toBeNull();
  });
});
