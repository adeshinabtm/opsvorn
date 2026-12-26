/**
 * Opsvorn synthetics CLI: run API and browser tests from CI and keep tests as code.
 *
 *   npx tsx opsvorn-synthetics.ts run --suite "Checkout" --junit reports/synthetics.xml
 *   npx tsx opsvorn-synthetics.ts run --tags "checkout -wip" --start-url "$PREVIEW_URL"
 *   npx tsx opsvorn-synthetics.ts pull opsvorn-synthetics.yaml
 *   npx tsx opsvorn-synthetics.ts push opsvorn-synthetics.yaml [--dry-run] [--prune]
 *
 * OPSVORN_URL and OPSVORN_API_KEY (a responder API key, Settings > API keys) say where to connect.
 * Branch, commit, pull request and pipeline links are read from GitHub Actions, GitLab CI, CircleCI,
 * Buildkite, Jenkins and Azure Pipelines (or from git), and shown on the batch in Opsvorn.
 *
 * Exit codes: 0 passed (non-blocking failures allowed), 1 a blocking test failed, the batch was
 * cancelled or timed out, 2 usage or connection errors.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { SyntheticBatch, SyntheticRunSummary } from '../src/shared/synthetics';

const HELP = `Usage: opsvorn-synthetics <command> [options]

Commands
  run                 Run tests in a CI batch and wait for the results (default)
  pull [file]         Write the tests as YAML (default opsvorn-synthetics.yaml, "-" for stdout)
  push [file]         Create, update (and with --prune delete) tests from a YAML file

Selecting tests (run; combine freely)
  --suite <name|id>           A suite and its per-test rules
  --tags <query>              Tag query, e.g. "checkout env:prod -wip" or "type:browser"
  --test <key|id>             A test by key (see Synthetics > test > Key) or id; repeatable

Overrides (run)
  --start-url <url>           Send requests for the first origin to this URL (preview deployments)
  --url-substitution <re>=><replacement>
                              Rewrite every URL, e.g. "https://www.acme.com=>https://pr-42.acme.dev"
  --var <NAME=value>          Variable override; repeatable
  --header <"Name: value">    Extra request header; repeatable
  --location <id>             Run from this location instead; repeatable
  --device <id>               Browser device (desktop, desktop_large, desktop_small, tablet, iphone, android); repeatable
  --app <build>               Mobile build URL, server path or device-cloud build id
  --mobile-device <name>      Mobile device name; repeatable
  --retries <n>               Retry failed runs up to n times (flaky runs are reported as such)
  --rule <blocking|non_blocking>
                              Execution rule for every selected test

Results (run)
  --junit <file>              Write a JUnit XML report
  --fail-on-non-blocking      Also fail on non-blocking failures
  --timeout <minutes>         Give up (and cancel the batch) after this long (default 30)
  --no-wait                   Start the batch and exit
  --json                      Print the final batch as JSON instead of the summary

Connection
  --url <url>                 Opsvorn URL (default $OPSVORN_URL)
  --api-key <key>             API key (default $OPSVORN_API_KEY)
  --meta <key=value>          Override CI metadata (branch, commit, pullRequest…); repeatable
`;

type Json = Record<string, any>;

class CliError extends Error {}

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    suite: { type: 'string' },
    tags: { type: 'string' },
    test: { type: 'string', multiple: true },
    'start-url': { type: 'string' },
    'url-substitution': { type: 'string' },
    var: { type: 'string', multiple: true },
    header: { type: 'string', multiple: true },
    location: { type: 'string', multiple: true },
    device: { type: 'string', multiple: true },
    app: { type: 'string' },
    'mobile-device': { type: 'string', multiple: true },
    retries: { type: 'string' },
    rule: { type: 'string' },
    junit: { type: 'string' },
    'fail-on-non-blocking': { type: 'boolean', default: false },
    timeout: { type: 'string' },
    'no-wait': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    url: { type: 'string' },
    'api-key': { type: 'string' },
    meta: { type: 'string', multiple: true },
    'dry-run': { type: 'boolean', default: false },
    prune: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = paint(32);
const red = paint(31);
const yellow = paint(33);
const dim = paint(2);
const bold = paint(1);

// OPSVORN_* are the names earlier pipelines use.
const baseUrl = (opts.url ?? process.env.OPSVORN_URL ?? '').replace(/\/+$/, '');
const apiKey = opts['api-key'] ?? process.env.OPSVORN_API_KEY ?? '';

async function api<T = Json>(method: string, route: string, body?: unknown, accept = 'application/json'): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/v1${route}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, accept, ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'user-agent': 'opsvorn-synthetics-ci' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    throw new CliError(`Cannot reach ${baseUrl}: ${(err as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 500);
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? message;
    } catch {
      // not JSON
    }
    if (res.status === 401) message = `${message} (check OPSVORN_API_KEY)`;
    throw new CliError(`${method} ${route} failed (HTTP ${res.status}): ${message}`);
  }
  return (accept === 'application/json' ? JSON.parse(text) : text) as T;
}

const pairs = (list: string[] | undefined, sep: string, what: string) => {
  const out: Record<string, string> = {};
  for (const item of list ?? []) {
    const i = item.indexOf(sep);
    if (i <= 0) throw new CliError(`${what} must look like NAME${sep}value: "${item}"`);
    out[item.slice(0, i).trim()] = item.slice(i + sep.length).trim();
  }
  return out;
};

// ------------------------------------------------------------------ CI metadata

function git(...args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Branch, commit and pipeline of the current CI job, by provider. */
function ciMetadata(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  if (env.GITHUB_ACTIONS === 'true') {
    const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
    const pr = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? '')?.[1];
    return {
      provider: 'github',
      repository: env.GITHUB_REPOSITORY ? `${server}/${env.GITHUB_REPOSITORY}` : undefined,
      branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
      commit: env.GITHUB_SHA,
      author: env.GITHUB_ACTOR,
      pullRequest: pr && env.GITHUB_REPOSITORY ? `${server}/${env.GITHUB_REPOSITORY}/pull/${pr}` : undefined,
      pipelineUrl: env.GITHUB_RUN_ID && env.GITHUB_REPOSITORY ? `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined,
      jobName: env.GITHUB_JOB,
    };
  }
  if (env.GITLAB_CI === 'true') {
    return {
      provider: 'gitlab',
      repository: env.CI_PROJECT_URL,
      branch: env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME,
      commit: env.CI_COMMIT_SHA,
      commitMessage: env.CI_COMMIT_TITLE,
      author: env.CI_COMMIT_AUTHOR || env.GITLAB_USER_LOGIN,
      pullRequest: env.CI_MERGE_REQUEST_IID && env.CI_PROJECT_URL ? `${env.CI_PROJECT_URL}/-/merge_requests/${env.CI_MERGE_REQUEST_IID}` : undefined,
      pipelineUrl: env.CI_PIPELINE_URL,
      jobName: env.CI_JOB_NAME,
    };
  }
  if (env.CIRCLECI === 'true') {
    return {
      provider: 'circleci',
      repository: env.CIRCLE_REPOSITORY_URL,
      branch: env.CIRCLE_BRANCH,
      commit: env.CIRCLE_SHA1,
      author: env.CIRCLE_USERNAME,
      pullRequest: env.CIRCLE_PULL_REQUEST,
      pipelineUrl: env.CIRCLE_BUILD_URL,
      jobName: env.CIRCLE_JOB,
    };
  }
  if (env.BUILDKITE === 'true') {
    return {
      provider: 'buildkite',
      repository: env.BUILDKITE_REPO,
      branch: env.BUILDKITE_BRANCH,
      commit: env.BUILDKITE_COMMIT,
      commitMessage: env.BUILDKITE_MESSAGE,
      author: env.BUILDKITE_BUILD_AUTHOR,
      pullRequest: env.BUILDKITE_PULL_REQUEST && env.BUILDKITE_PULL_REQUEST !== 'false' ? env.BUILDKITE_PULL_REQUEST : undefined,
      pipelineUrl: env.BUILDKITE_BUILD_URL,
      jobName: env.BUILDKITE_LABEL,
    };
  }
  if (env.TF_BUILD === 'True') {
    return {
      provider: 'azure',
      repository: env.BUILD_REPOSITORY_URI,
      branch: env.SYSTEM_PULLREQUEST_SOURCEBRANCH?.replace(/^refs\/heads\//, '') || env.BUILD_SOURCEBRANCHNAME,
      commit: env.BUILD_SOURCEVERSION,
      commitMessage: env.BUILD_SOURCEVERSIONMESSAGE,
      author: env.BUILD_REQUESTEDFOR,
      pullRequest: env.SYSTEM_PULLREQUEST_PULLREQUESTID,
      pipelineUrl:
        env.SYSTEM_TEAMFOUNDATIONCOLLECTIONURI && env.BUILD_BUILDID ? `${env.SYSTEM_TEAMFOUNDATIONCOLLECTIONURI}${env.SYSTEM_TEAMPROJECT ?? ''}/_build/results?buildId=${env.BUILD_BUILDID}` : undefined,
      jobName: env.SYSTEM_JOBDISPLAYNAME,
    };
  }
  if (env.JENKINS_URL) {
    return {
      provider: 'jenkins',
      repository: env.GIT_URL,
      branch: env.CHANGE_BRANCH || env.BRANCH_NAME || env.GIT_BRANCH?.replace(/^origin\//, ''),
      commit: env.GIT_COMMIT,
      author: env.CHANGE_AUTHOR,
      pullRequest: env.CHANGE_URL || env.CHANGE_ID,
      pipelineUrl: env.BUILD_URL,
      jobName: env.JOB_NAME,
    };
  }
  return { provider: env.CI ? 'ci' : 'local' };
}

function metadata(): Record<string, string> {
  const meta: Record<string, string | undefined> = ciMetadata();
  meta.branch ??= git('rev-parse', '--abbrev-ref', 'HEAD');
  meta.commit ??= git('rev-parse', 'HEAD');
  meta.commitMessage ??= meta.commit ? git('log', '-1', '--format=%s', meta.commit) : undefined;
  meta.author ??= meta.commit ? git('log', '-1', '--format=%an', meta.commit) : undefined;
  if (meta.branch === 'HEAD') delete meta.branch;
  Object.assign(meta, pairs(opts.meta, '=', '--meta'));
  return Object.fromEntries(Object.entries(meta).filter((e): e is [string, string] => Boolean(e[1])));
}

// ------------------------------------------------------------------ run

const seconds = (ms: number | null | undefined) => (ms === null || ms === undefined ? '' : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
const DONE = new Set(['passed', 'failed', 'error', 'cancelled']);

function where(r: SyntheticRunSummary): string {
  return [r.locationName ?? r.locationId, r.device].filter(Boolean).join(' · ');
}

function runLine(r: SyntheticRunSummary): string {
  const tail = dim(`${where(r)} · ${seconds(r.durationMs)}${r.attempt > 1 ? ` · attempt ${r.attempt}` : ''}`);
  if (r.status === 'passed') return `${green('✓')} ${r.testName} ${tail}${r.flaky ? ` ${yellow('flaky')}` : ''}`;
  if (r.status === 'cancelled') return `${dim('○')} ${r.testName} ${tail} ${dim(r.message ?? 'cancelled')}`;
  const mark = r.blocking ? red('✗') : yellow('!');
  return `${mark} ${r.testName} ${tail}${r.blocking ? '' : ` ${yellow('non-blocking')}`}\n    ${r.message ?? 'Failed'}`;
}

/** GitHub Actions: annotations on failures and a job summary table. */
function githubReport(batch: SyntheticBatch, runs: SyntheticRunSummary[], url: string) {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const esc = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (const r of runs) {
    if (r.status !== 'failed' && r.status !== 'error') continue;
    const level = r.blocking ? 'error' : 'warning';
    console.log(`::${level} title=${esc(`Synthetic test failed: ${r.testName}`)}::${esc(`${r.message ?? 'Failed'} (${where(r)}) ${baseUrl}/synthetics/runs/${r.id}`)}`);
  }
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const icon = (r: SyntheticRunSummary) => (r.status === 'passed' ? (r.flaky ? '🟡' : '✅') : r.status === 'cancelled' ? '⚪' : r.blocking ? '❌' : '⚠️');
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lines = [
    `### Opsvorn synthetics: ${batch.status}${batch.suiteName ? ` · ${batch.suiteName}` : ''}`,
    '',
    `${batch.counts.passed} passed, ${batch.counts.blockingFailed} failed, ${batch.counts.nonBlockingFailed} non-blocking failures, ${batch.counts.flaky} flaky · [Open in Opsvorn](${url})`,
    '',
    '| | Test | Where | Duration | Result |',
    '|---|---|---|---|---|',
    ...runs.map((r) => `| ${icon(r)} | [${cell(r.testName)}](${baseUrl}/synthetics/runs/${r.id}) | ${cell(where(r))} | ${seconds(r.durationMs)} | ${cell(r.message ?? r.status)} |`),
    '',
  ];
  appendFileSync(file, `${lines.join('\n')}\n`);
}

async function run(): Promise<number> {
  const tests = (opts.test ?? []).map((t) => (/^[0-9a-f-]{36}$/i.test(t) ? { id: t } : { key: t.toLowerCase() }));
  if (!tests.length && !opts.tags && !opts.suite) throw new CliError('Select tests with --suite, --tags or --test (see --help)');
  const rule = opts.rule;
  if (rule && rule !== 'blocking' && rule !== 'non_blocking') throw new CliError('--rule is blocking or non_blocking');
  const overrides: Json = {};
  if (opts['start-url']) overrides.startUrl = opts['start-url'];
  if (opts['url-substitution']) {
    const [pattern, replacement] = opts['url-substitution'].split('=>');
    if (!pattern || replacement === undefined) throw new CliError('--url-substitution must look like "<regex>=><replacement>"');
    overrides.startUrlSubstitution = { pattern, replacement };
  }
  const variables = pairs(opts.var, '=', '--var');
  if (Object.keys(variables).length) overrides.variables = variables;
  const headers = pairs(opts.header, ':', '--header');
  if (Object.keys(headers).length) overrides.headers = headers;
  if (opts.location?.length) overrides.locations = opts.location;
  if (opts.device?.length) overrides.devices = opts.device;
  if (opts.app) overrides.app = opts.app;
  if (opts['mobile-device']?.length) overrides.mobileDevices = opts['mobile-device'].map((name) => ({ name }));
  if (opts.retries !== undefined) overrides.retries = { count: Number(opts.retries), intervalMs: 1000 };
  if (rule) overrides.executionRule = rule;
  const timeoutMs = Number(opts.timeout ?? 30) * 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new CliError('--timeout is a number of minutes');

  const created = await api<{ batch: SyntheticBatch; runs: SyntheticRunSummary[]; url: string; skipped: string[] }>('POST', '/synthetics/ci/batches', {
    tests,
    ...(opts.tags ? { tagQuery: opts.tags } : {}),
    ...(opts.suite ? { suite: opts.suite } : {}),
    overrides,
    metadata: metadata(),
  });
  const { batch } = created;
  if (!opts.json) {
    const unique = new Set(created.runs.map((r) => r.testId)).size;
    console.log(`${bold('Opsvorn synthetics')} ${dim(`batch ${batch.id.slice(0, 8)}`)}: ${unique} test(s), ${created.runs.length} run(s)${batch.suiteName ? ` from ${batch.suiteName}` : ''}`);
    console.log(dim(created.url));
    if (created.skipped.length) console.log(dim(`Skipped by their execution rule: ${created.skipped.join(', ')}`));
  }
  if (opts['no-wait']) {
    if (opts.json) console.log(JSON.stringify(created, null, 2));
    return 0;
  }

  let cancelling = false;
  const cancel = async (reason: string) => {
    if (cancelling) return;
    cancelling = true;
    console.error(yellow(`\n${reason}: cancelling the batch…`));
    await api('POST', `/synthetics/ci/batches/${batch.id}/cancel`).catch(() => undefined);
  };
  const onSignal = () => void cancel('Interrupted').finally(() => process.exit(130));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const printed = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let state = created;
  let timedOut = false;
  for (;;) {
    for (const r of state.runs) {
      if (DONE.has(r.status) && !printed.has(r.id)) {
        printed.add(r.id);
        if (!opts.json) console.log(runLine(r));
      }
    }
    if (state.batch.status !== 'running') break;
    if (Date.now() >= deadline) {
      timedOut = true;
      await cancel(`Timed out after ${opts.timeout ?? 30} minute(s)`);
      state = await api('GET', `/synthetics/ci/batches/${batch.id}`);
      break;
    }
    const wait = Math.max(1, Math.min(30, Math.ceil((deadline - Date.now()) / 1000)));
    state = await api('GET', `/synthetics/ci/batches/${batch.id}?wait=${wait}`);
  }
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);

  if (opts.junit) {
    const xml = await api<string>('GET', `/synthetics/ci/batches/${batch.id}/junit`, undefined, 'application/xml');
    mkdirSync(path.dirname(path.resolve(opts.junit)), { recursive: true });
    writeFileSync(opts.junit, xml);
  }
  const final = state.batch;
  githubReport(final, state.runs, state.url);
  const c = final.counts;
  const failed = timedOut || final.status === 'cancelled' || c.blockingFailed > 0 || (opts['fail-on-non-blocking'] && c.nonBlockingFailed > 0);
  if (opts.json) console.log(JSON.stringify(state, null, 2));
  else {
    const parts = [green(`${c.passed} passed`)];
    if (c.blockingFailed) parts.push(red(`${c.blockingFailed} failed`));
    if (c.nonBlockingFailed) parts.push(yellow(`${c.nonBlockingFailed} non-blocking failure(s)`));
    if (c.flaky) parts.push(yellow(`${c.flaky} flaky`));
    if (c.cancelled) parts.push(dim(`${c.cancelled} cancelled`));
    console.log(`\n${failed ? red(bold('FAILED')) : green(bold('PASSED'))} ${parts.join(', ')} in ${seconds(final.durationMs)}`);
    if (opts.junit) console.log(dim(`JUnit report: ${opts.junit}`));
    console.log(state.url);
  }
  return failed ? 1 : 0;
}

// ------------------------------------------------------------------ tests as code

async function pull(file: string): Promise<number> {
  const yaml = await api<string>('GET', '/synthetics/export?format=yaml', undefined, 'text/yaml');
  if (file === '-') process.stdout.write(yaml);
  else {
    writeFileSync(file, yaml);
    const count = (yaml.match(/^ {2}- key:/gm) ?? []).length;
    console.log(`Wrote ${count} test(s) to ${file}`);
  }
  return 0;
}

interface SyncPlan {
  create: Array<{ key: string; name: string }>;
  update: Array<{ key: string; name: string; changes?: string[]; adopted?: boolean }>;
  unchanged: Array<{ key: string }>;
  delete: Array<{ key: string; name: string }>;
  errors: Array<{ key: string; name: string; error: string }>;
  applied: boolean;
}

async function push(file: string): Promise<number> {
  let yaml: string;
  try {
    yaml = readFileSync(file, 'utf8');
  } catch {
    throw new CliError(`Cannot read ${file}`);
  }
  const plan = await api<SyncPlan>('PUT', '/synthetics/sync', { yaml, dryRun: opts['dry-run'], prune: opts.prune });
  for (const c of plan.create) console.log(`${green('+')} ${c.key} ${dim(c.name)}`);
  for (const c of plan.update) console.log(`${yellow('~')} ${c.key} ${dim([c.adopted ? 'adopting the existing test' : '', (c.changes ?? []).join(', ')].filter(Boolean).join('; '))}`);
  for (const c of plan.delete) console.log(`${red('-')} ${c.key} ${dim(c.name)}`);
  for (const e of plan.errors) console.log(`${red('✗')} ${e.key || e.name}: ${e.error}`);
  const summary = `${plan.create.length} to create, ${plan.update.length} to update, ${plan.delete.length} to delete, ${plan.unchanged.length} unchanged`;
  if (plan.errors.length) {
    console.log(red(`\nNothing applied: fix the ${plan.errors.length} error(s) above. (${summary})`));
    return 1;
  }
  console.log(`\n${plan.applied ? green('Applied') : yellow('Dry run')}: ${summary}`);
  return 0;
}

async function main(): Promise<number> {
  const [command = 'run', file] = positionals;
  if (opts.help || command === 'help') {
    console.log(HELP);
    return 0;
  }
  if (!['run', 'pull', 'push'].includes(command)) throw new CliError(`Unknown command "${command}" (run, pull or push)`);
  if (!baseUrl) throw new CliError('Set OPSVORN_URL (or --url) to your Opsvorn address');
  if (!apiKey) throw new CliError('Set OPSVORN_API_KEY (or --api-key) to a responder API key');
  if (command === 'pull') return pull(file ?? 'opsvorn-synthetics.yaml');
  if (command === 'push') return push(file ?? 'opsvorn-synthetics.yaml');
  return run();
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(red(err instanceof CliError ? err.message : `Unexpected error: ${(err as Error).stack ?? err}`));
    process.exit(2);
  },
);
