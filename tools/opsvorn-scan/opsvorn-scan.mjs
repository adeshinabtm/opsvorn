#!/usr/bin/env node
// opsvorn-scan: uploads a repository (or SARIF logs) to Opsvorn code security and applies the CI gate.
// Zero dependencies; Node.js 18 or later. Run `opsvorn-scan --help` for usage.
import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

export const VERSION = '0.1.0';
export const EXIT = { passed: 0, failed: 1, usage: 2, error: 3 };
const HISTORY_ENTRY = '.opsvorn-scan/history.patch';
const HISTORY_MAX_BYTES = 50_000_000;
const UPLOAD_MAX_BYTES = 24 * 1024 * 1024;
const TOTAL_MAX_BYTES = 100_000_000;
const MAX_FILES = 10_000;

const HELP = `opsvorn-scan ${VERSION}: scan a repository with Opsvorn code security and gate the build.

Usage:
  opsvorn-scan [path] [options]            upload source (tar.gz) and wait for the gate
  opsvorn-scan --sarif results.sarif ...   import SARIF logs from other scanners

Connection:
  --url URL               Opsvorn base URL (env OPSVORN_URL)
  --api-key KEY           API key with the responder role (env OPSVORN_API_KEY; prefer the env var)

Repository (detected from git and CI variables when omitted):
  --repo owner/name       repository name           --branch NAME     branch
  --commit SHA            commit                    --pr N            pull request number
  --base-branch NAME      PR target branch          --base-commit SHA base commit
  --pr-title TEXT         PR title                  --default-branch NAME

Scan:
  --history [N]           also scan the last N commits for secrets (default 200)
  --exclude GLOB          skip paths (repeatable), e.g. --exclude 'fixtures/**'
  --no-secrets            skip the secrets scan       --no-sast   skip SAST
  --max-file-kb N         largest file uploaded (default 1000)
  --sarif FILE            upload a SARIF 2.1.0 log instead of source (repeatable)
  --dry-run               list what would be uploaded and exit

Gate:
  --fail-on LIST          severities that fail the build (default: server policy, e.g. critical,high)
  --[no-]fail-on-secrets  fail on new secrets       --production-only  only production-reachable code
  --all-findings          count every finding, not only new ones
  --no-fail               report only; always exit 0 (unless the upload fails)
  --no-wait               upload and exit without waiting for results
  --timeout SECONDS       how long to wait for results (default 600)

Output:
  --format text|json|markdown|github   (default: github on GitHub Actions, else text)
  --check-run FILE        write the GitHub check-run payload (JSON) to FILE
  --comment FILE          write the pull request comment (markdown) to FILE
  --quiet                 only print the gate result

Exit codes: 0 passed, 1 gate failed, 2 usage error, 3 upload or server error.
`;

// ---------------------------------------------------------------- arguments

const BOOL_FLAGS = new Set(['dry-run', 'no-secrets', 'no-sast', 'no-fail', 'no-wait', 'quiet', 'production-only', 'all-findings', 'fail-on-secrets', 'no-fail-on-secrets', 'help', 'version']);
const LIST_FLAGS = new Set(['exclude', 'sarif']);
const VALUE_FLAGS = new Set([
  'url',
  'api-key',
  'repo',
  'branch',
  'commit',
  'pr',
  'base-branch',
  'base-commit',
  'pr-title',
  'default-branch',
  'max-file-kb',
  'fail-on',
  'timeout',
  'format',
  'check-run',
  'comment',
]);

export class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = { exclude: [], sarif: [], paths: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '-v') {
      opts.version = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      opts.paths.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const key = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (name === 'history') {
      const next = inline ?? argv[i + 1];
      if (next !== undefined && /^\d+$/.test(next)) {
        opts.history = Math.max(1, Number(next));
        if (inline === undefined) i++;
      } else if (inline !== undefined) throw new UsageError('--history takes a number of commits');
      else opts.history = 200;
      continue;
    }
    if (BOOL_FLAGS.has(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      opts[key] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name) && !LIST_FLAGS.has(name)) throw new UsageError(`Unknown option --${name}`);
    const value = inline ?? argv[++i];
    if (value === undefined || (inline === undefined && value.startsWith('--'))) throw new UsageError(`--${name} needs a value`);
    if (LIST_FLAGS.has(name)) opts[key].push(value);
    else opts[key] = value;
  }
  if (opts.paths.length > 1) throw new UsageError('Give at most one path');
  return opts;
}

// ---------------------------------------------------------------- git and CI metadata

function git(cwd, args, max = 16 * 1024 * 1024) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: max, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** owner/name and a credential-free https URL from a git remote. */
export function parseRemote(remote) {
  if (!remote) return { name: null, url: null };
  let host = null;
  let p = null;
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/)(.+)$/.exec(remote);
  if (scp && !remote.includes('://')) {
    host = scp[1];
    p = scp[2];
  } else {
    try {
      const u = new URL(remote);
      host = u.protocol === 'file:' ? null : u.protocol === 'http:' || u.protocol === 'https:' ? u.host : u.hostname;
      p = u.pathname;
    } catch {
      return { name: null, url: null };
    }
  }
  p = p.replace(/^\/+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!p || !host) return { name: p ? p.split('/').slice(-2).join('/') : null, url: null };
  return { name: p, url: `https://${host}/${p}` };
}

function githubEvent(env) {
  const file = env.GITHUB_EVENT_PATH;
  if (!file) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function detectMeta(root, opts, env = process.env) {
  const remote = parseRemote(git(root, ['config', '--get', 'remote.origin.url']));
  const head = git(root, ['rev-parse', 'HEAD']);
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const originHead = git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const meta = {
    repo: remote.name,
    url: remote.url,
    branch: branch && branch !== 'HEAD' ? branch : null,
    commit: head,
    defaultBranch: originHead ? originHead.replace(/^origin\//, '') : null,
    baseBranch: null,
    baseCommit: null,
    pr: null,
    prTitle: null,
  };
  if (env.GITHUB_ACTIONS === 'true') {
    if (env.GITHUB_REPOSITORY) {
      meta.repo = env.GITHUB_REPOSITORY;
      meta.url = `${(env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '')}/${env.GITHUB_REPOSITORY}`;
    }
    meta.commit = env.GITHUB_SHA || meta.commit;
    meta.branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || meta.branch;
    const prRef = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF || '');
    const event = githubEvent(env);
    const pull = event?.pull_request;
    if (pull) {
      meta.pr = pull.number ?? null;
      meta.prTitle = pull.title ?? null;
      // Report on the PR head (what check runs attach to), not the synthetic merge commit.
      meta.commit = pull.head?.sha || meta.commit;
      meta.branch = pull.head?.ref || meta.branch;
      meta.baseBranch = pull.base?.ref || null;
      meta.baseCommit = pull.base?.sha || null;
    } else if (prRef) meta.pr = Number(prRef[1]);
    if (event?.repository?.default_branch) meta.defaultBranch = event.repository.default_branch;
    if (!meta.baseBranch && env.GITHUB_BASE_REF) meta.baseBranch = env.GITHUB_BASE_REF;
    if (meta.branch && /^\d+\/merge$/.test(meta.branch)) meta.branch = null;
  } else if (env.GITLAB_CI === 'true') {
    meta.repo = env.CI_PROJECT_PATH || meta.repo;
    meta.url = env.CI_PROJECT_URL || meta.url;
    meta.commit = env.CI_COMMIT_SHA || meta.commit;
    meta.branch = env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME || meta.branch;
    meta.defaultBranch = env.CI_DEFAULT_BRANCH || meta.defaultBranch;
    if (env.CI_MERGE_REQUEST_IID) {
      meta.pr = Number(env.CI_MERGE_REQUEST_IID);
      meta.prTitle = env.CI_MERGE_REQUEST_TITLE || null;
      meta.baseBranch = env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME || null;
      meta.baseCommit = env.CI_MERGE_REQUEST_DIFF_BASE_SHA || null;
    }
  }
  const pick = (flag, envName, current) => (flag !== undefined ? flag : env[envName] || current);
  meta.repo = pick(opts.repo, 'OPSVORN_REPO', meta.repo);
  meta.branch = pick(opts.branch, 'OPSVORN_BRANCH', meta.branch);
  meta.commit = pick(opts.commit, 'OPSVORN_COMMIT', meta.commit);
  meta.defaultBranch = pick(opts.defaultBranch, 'OPSVORN_DEFAULT_BRANCH', meta.defaultBranch);
  meta.baseBranch = pick(opts.baseBranch, 'OPSVORN_BASE_BRANCH', meta.baseBranch);
  meta.baseCommit = pick(opts.baseCommit, 'OPSVORN_BASE_COMMIT', meta.baseCommit);
  meta.prTitle = pick(opts.prTitle, 'OPSVORN_PR_TITLE', meta.prTitle);
  const pr = pick(opts.pr, 'OPSVORN_PR', meta.pr);
  if (pr !== null && pr !== undefined && pr !== '') {
    if (!/^\d+$/.test(String(pr)) || Number(pr) < 1) throw new UsageError(`Invalid pull request number ${pr}`);
    meta.pr = Number(pr);
  } else meta.pr = null;
  if (meta.commit && !/^[0-9a-f]{4,64}$/i.test(meta.commit)) throw new UsageError(`Invalid commit ${meta.commit}`);
  if (!meta.repo) throw new UsageError(`${path.resolve(root)} has no git remote to name the repository: pass --repo owner/name`);
  return meta;
}

// ---------------------------------------------------------------- files

const SKIP_DIRS = new Set(
  (
    'node_modules bower_components jspm_packages vendor vendors third_party third-party thirdparty external dist build out target .next .nuxt ' +
    '.svelte-kit .output coverage .git .hg .svn __pycache__ .venv venv site-packages .tox .mypy_cache .pytest_cache .gradle .idea .vscode ' +
    '.terraform .cache .turbo .parcel-cache Pods DerivedData'
  ).split(' '),
);
const BINARY_EXT = new Set(
  (
    'png jpg jpeg gif bmp ico icns webp avif tif tiff psd svgz heic pdf zip gz tgz bz2 xz 7z rar zst tar jar war ear class dex apk aab ipa ' +
    'so dylib dll exe bin obj o a lib wasm pyc pyo pyd whl egg woff woff2 ttf otf eot mp3 mp4 m4a mov avi mkv webm ogg wav flac ' +
    'sqlite sqlite3 db mdb parquet avro orc pb onnx pt pth h5 pkl npy npz keystore p12 pfx jks der dat iso img dmg'
  ).split(' '),
);
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'Cargo.lock', 'Gemfile.lock', 'poetry.lock', 'Pipfile.lock', 'composer.lock', 'go.sum', 'gradle.lockfile', 'packages.lock.json', 'mix.lock', 'uv.lock']);

/** Glob to RegExp: `**` any depth, `*` within a segment, `?` one character; patterns without a slash match at any depth. */
export function globToRegExp(glob) {
  let g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  const anchored = g.includes('/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}(?:/.*)?$`);
}

function skipReason(rel, excludes) {
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  if (parts[0] === '.opsvorn-scan') return 'reserved';
  for (const dir of parts.slice(0, -1)) if (SKIP_DIRS.has(dir)) return 'vendored';
  if (excludes.some((re) => re.test(rel))) return 'excluded';
  if (LOCKFILES.has(base)) return 'lockfile';
  if (/\.(min|bundle|chunk)\.(js|mjs|cjs|css)$|\.map$/i.test(base)) return 'generated';
  const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : '';
  if (BINARY_EXT.has(ext)) return 'binary';
  return null;
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32)) ctrl++;
  }
  return n > 0 && ctrl / n > 0.1;
}

function walk(root) {
  const out = [];
  const visit = (dir, rel, depth) => {
    if (depth > 40) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) visit(path.join(dir, e.name), r, depth + 1);
      } else if (e.isFile()) out.push(r);
    }
  };
  visit(root, '', 0);
  return out;
}

/** Files to upload: git's view (tracked plus untracked, not ignored) when available, else a directory walk. */
export function collectFiles(root, opts = {}) {
  const excludes = (opts.exclude ?? []).map(globToRegExp);
  const maxFile = Math.max(1, Number(opts.maxFileKb ?? 1000) || 1000) * 1024;
  const listed = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 512 * 1024 * 1024);
  const paths = listed !== null ? [...new Set(listed.split('\0').filter(Boolean))] : walk(root);
  const files = [];
  const skipped = {};
  let bytes = 0;
  const skip = (why) => (skipped[why] = (skipped[why] ?? 0) + 1);
  for (const rel of paths.sort()) {
    const why = skipReason(rel, excludes);
    if (why) {
      skip(why);
      continue;
    }
    const abs = path.join(root, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      skip(st.isSymbolicLink() ? 'symlink' : 'special');
      continue;
    }
    if (st.size > maxFile) {
      skip('too_large');
      continue;
    }
    if (files.length >= MAX_FILES || bytes + st.size > TOTAL_MAX_BYTES) {
      skip('over_limit');
      continue;
    }
    const data = readFileSync(abs);
    if (looksBinary(data)) {
      skip('binary');
      continue;
    }
    files.push({ path: rel, data });
    bytes += data.length;
  }
  return { files, bytes, skipped };
}

/** `git log -p` of the last N commits (their added lines feed the history secrets scan). */
export function collectHistory(root, commits) {
  const args = [
    '-c',
    'core.quotepath=off',
    'log',
    '-p',
    '--relative',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-decorate',
    '--no-renames',
    '-U0',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--format=commit %H',
    `-n${commits}`,
  ];
  let log = git(root, args, HISTORY_MAX_BYTES * 4);
  if (!log) return null;
  while (log && Buffer.byteLength(log) > HISTORY_MAX_BYTES) {
    const cut = log.lastIndexOf('\ncommit ', Math.min(log.length - 1, HISTORY_MAX_BYTES));
    log = cut > 0 ? log.slice(0, cut) : '';
  }
  return log ? `${log}\n` : null;
}

// ---------------------------------------------------------------- tar

function header(name, size, type) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);

/** pax record `<len> path=<name>\n`, where len counts its own digits. */
function paxRecord(name) {
  const body = Buffer.byteLength(` path=${name}\n`);
  let len = body + String(body).length;
  if (String(len).length !== String(len - body).length) len = body + String(len).length;
  return Buffer.from(`${len} path=${name}\n`, 'utf8');
}

/** ustar archive; names longer than 100 bytes get a pax `path` record. */
export function tar(entries) {
  const parts = [];
  for (const { path: name, data } of entries) {
    if (Buffer.byteLength(name) > 100) {
      const rec = paxRecord(name);
      parts.push(header('PaxHeader', rec.length, 'x'), rec, pad(rec.length));
    }
    const short = Buffer.from(name, 'utf8').subarray(0, 100).toString('utf8').replace(/\uFFFD+$/, '');
    parts.push(header(short, data.length, '0'), data, pad(data.length));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- HTTP

function client(base, key) {
  const root = base.replace(/\/+$/, '');
  return async function request(method, route, { query, body, type, timeoutMs = 60_000 } = {}) {
    const url = new URL(`${root}/api/v1/code-security${route}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const headers = { authorization: `Bearer ${key}`, 'user-agent': `opsvorn-scan/${VERSION}`, accept: 'application/json' };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = type ?? 'application/json';
      payload = Buffer.isBuffer(body) ? body : JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const why = err?.name === 'TimeoutError' ? 'timed out' : (err?.cause?.code ?? err?.cause?.message ?? err?.message ?? String(err));
      throw new Error(`${method} ${url.pathname}: ${why}`);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text.slice(0, 300) };
    }
    if (!res.ok) {
      const detail = Array.isArray(data?.errors) && data.errors.length ? `\n  - ${data.errors.slice(0, 10).join('\n  - ')}` : '';
      const err = new Error(`${method} ${url.pathname} → HTTP ${res.status}: ${data?.error ?? res.statusText}${detail}`);
      err.status = res.status;
      throw err;
    }
    return data;
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForGate(request, meta, scans, policy, deadline) {
  let delay = 1000;
  for (;;) {
    if (meta.commit) {
      const gate = policy
        ? await request('POST', '/gate', { body: { repo: meta.repo, commit: meta.commit, pr: meta.pr ?? undefined, policy } })
        : await request('GET', '/gate', { query: { repo: meta.repo, commit: meta.commit, pr: meta.pr } });
      if (gate.status !== 'pending') return gate;
    } else {
      const states = await Promise.all(scans.map((s) => request('GET', `/scans/${s.id}`)));
      if (states.every((s) => s.status === 'completed' || s.status === 'failed')) {
        const gates = await Promise.all(scans.map((s) => request('GET', `/scans/${s.id}/gate`)));
        return gates.find((g) => g.status === 'failed') ?? gates[0];
      }
    }
    if (Date.now() + delay > deadline) return null;
    await sleep(delay);
    delay = Math.min(delay * 1.5, 10_000);
  }
}

// ---------------------------------------------------------------- output

const SEV = { critical: 'CRITICAL', high: 'HIGH', medium: 'MEDIUM', low: 'LOW', info: 'INFO' };

function ghEscape(s, prop = false) {
  let out = String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  if (prop) out = out.replace(/:/g, '%3A').replace(/,/g, '%2C');
  return out;
}

function printText(gate, base, log) {
  const mark = gate.status === 'passed' ? '✓' : gate.status === 'failed' ? '✗' : '…';
  log(`${mark} ${gate.checkRun?.name ?? 'Opsvorn Code Security'}: ${gate.status}: ${gate.summary}`);
  for (const v of gate.violations ?? []) {
    log(`  ${(SEV[v.severity] ?? v.severity).padEnd(8)} ${v.ruleId}  ${v.path}:${v.line}  ${v.title}${v.reachable ? '  (reachable in production)' : ''}`);
  }
  if (gate.scanId) log(`Details: ${base.replace(/\/+$/, '')}/code-security/scans/${gate.scanId}`);
}

function printGitHub(gate, env) {
  for (const a of gate.checkRun?.output?.annotations ?? []) {
    const level = a.annotation_level === 'failure' ? 'error' : a.annotation_level === 'warning' ? 'warning' : 'notice';
    const props = `file=${ghEscape(a.path, true)},line=${a.start_line},endLine=${a.end_line},title=${ghEscape(a.title, true)}`;
    process.stdout.write(`::${level} ${props}::${ghEscape(a.message)}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY && gate.comment) {
    try {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${gate.comment}\n`);
    } catch {
      // The job summary is best effort.
    }
  }
}

// ---------------------------------------------------------------- main

function policyOf(opts) {
  const p = {};
  if (opts.failOn !== undefined) {
    const list = String(opts.failOn)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const bad = list.find((s) => !(s in SEV));
    if (bad) throw new UsageError(`Unknown severity ${bad} in --fail-on`);
    p.failOn = list;
  }
  if (opts.failOnSecrets) p.failOnSecrets = true;
  if (opts.noFailOnSecrets) p.failOnSecrets = false;
  if (opts.productionOnly) p.productionOnly = true;
  if (opts.allFindings) p.onlyNew = false;
  return Object.keys(p).length ? p : null;
}

const fmtBytes = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

export async function main(argv = process.argv.slice(2), env = process.env) {
  // These settings were called VIGIL_* before; the old names still work.
  env = { ...Object.fromEntries(Object.entries(env).flatMap(([k, v]) => (k.startsWith('VIGIL_') ? [[`OPSVORN_${k.slice(6)}`, v]] : []))), ...env };
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`opsvorn-scan: ${err.message}\nRun opsvorn-scan --help for usage.\n`);
    return EXIT.usage;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return EXIT.passed;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return EXIT.passed;
  }
  const format = opts.format ?? (env.GITHUB_ACTIONS === 'true' ? 'github' : 'text');
  if (!['text', 'json', 'markdown', 'github'].includes(format)) {
    process.stderr.write(`opsvorn-scan: unknown --format ${format}\n`);
    return EXIT.usage;
  }
  const quiet = !!opts.quiet || format === 'json' || format === 'markdown';
  const info = (msg) => {
    if (!quiet) process.stderr.write(`${msg}\n`);
  };
  const out = (msg) => process.stdout.write(`${msg}\n`);

  const root = path.resolve(opts.paths[0] ?? '.');
  let meta;
  let policy;
  try {
    let st;
    try {
      st = lstatSync(root);
    } catch {
      throw new UsageError(`${root} does not exist`);
    }
    if (!st.isDirectory()) throw new UsageError(`${root} is not a directory`);
    meta = detectMeta(root, opts, env);
    policy = policyOf(opts);
    if (policy && !meta.commit) throw new UsageError('Gate options (--fail-on, --all-findings, …) need a commit (--commit or a git checkout)');
  } catch (err) {
    process.stderr.write(`opsvorn-scan: ${err.message}\n`);
    return EXIT.usage;
  }

  let upload = null;
  if (!opts.sarif.length) {
    const collected = collectFiles(root, opts);
    const history = opts.history && !opts.noSecrets ? collectHistory(root, opts.history) : null;
    const entries = collected.files.map((f) => ({ path: f.path, data: f.data }));
    if (history) entries.push({ path: HISTORY_ENTRY, data: Buffer.from(history, 'utf8') });
    const skippedText = Object.entries(collected.skipped)
      .map(([k, v]) => `${v} ${k.replace(/_/g, ' ')}`)
      .join(', ');
    if (opts.dryRun) {
      for (const f of collected.files) out(f.path);
      info(`${collected.files.length} files (${fmtBytes(collected.bytes)})${skippedText ? `; skipped ${skippedText}` : ''}${history ? `; history ${fmtBytes(Buffer.byteLength(history))}` : ''}`);
      return EXIT.passed;
    }
    if (!collected.files.length && !history) {
      process.stderr.write('opsvorn-scan: no source files to upload\n');
      return EXIT.usage;
    }
    const gz = gzipSync(tar(entries), { level: 6 });
    if (gz.length > UPLOAD_MAX_BYTES) {
      process.stderr.write(`opsvorn-scan: the archive is ${fmtBytes(gz.length)} compressed (limit ${fmtBytes(UPLOAD_MAX_BYTES)}); add --exclude patterns\n`);
      return EXIT.usage;
    }
    upload = { gz, files: collected.files.length, bytes: collected.bytes, skippedText, history: !!history };
  } else if (opts.dryRun) {
    for (const f of opts.sarif) out(f);
    return EXIT.passed;
  }

  const base = (opts.url ?? env.OPSVORN_URL ?? '').trim();
  const key = (opts.apiKey ?? env.OPSVORN_API_KEY ?? '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(base)) {
    process.stderr.write('opsvorn-scan: set --url or OPSVORN_URL to your Opsvorn server (http:// or https://)\n');
    return EXIT.usage;
  }
  if (!key) {
    process.stderr.write('opsvorn-scan: set OPSVORN_API_KEY to an API key with the responder role\n');
    return EXIT.usage;
  }
  const request = client(base, key);
  const timeoutMs = Math.max(10, Number(opts.timeout ?? 600) || 600) * 1000;
  const deadline = Date.now() + timeoutMs;
  const wait = !opts.noWait;
  const query = {
    repo: meta.repo,
    url: meta.url,
    branch: meta.branch,
    defaultBranch: meta.defaultBranch,
    commit: meta.commit,
    baseBranch: meta.baseBranch,
    baseCommit: meta.baseCommit,
    pr: meta.pr,
    prTitle: meta.prTitle,
    source: env.CI ? 'ci' : 'cli',
  };
  info(`opsvorn-scan ${VERSION} → ${base}`);
  info(`Repository ${meta.repo}${meta.branch ? `  branch ${meta.branch}` : ''}${meta.commit ? `  commit ${meta.commit.slice(0, 12)}` : ''}${meta.pr ? `  PR #${meta.pr}` : ''}`);

  const scans = [];
  let gate = null;
  try {
    if (upload) {
      info(`Uploading ${upload.files} ${upload.files === 1 ? 'file' : 'files'} (${fmtBytes(upload.bytes)}, ${fmtBytes(upload.gz.length)} compressed)${upload.history ? ' with history' : ''}${upload.skippedText ? `; skipped ${upload.skippedText}` : ''}`);
      const res = await request('POST', '/scans/tarball', {
        query: { ...query, wait: wait && !policy ? 1 : 0, secrets: opts.noSecrets ? 0 : undefined, sast: opts.noSast ? 0 : undefined },
        body: upload.gz,
        type: 'application/gzip',
        timeoutMs: Math.max(30_000, deadline - Date.now()),
      });
      scans.push(...res.scans);
      gate = res.gate;
    } else {
      for (const file of opts.sarif) {
        let data;
        try {
          data = readFileSync(path.resolve(file));
        } catch (err) {
          process.stderr.write(`opsvorn-scan: cannot read ${file}: ${err.message}\n`);
          return EXIT.usage;
        }
        const gz = gzipSync(data);
        if (gz.length > UPLOAD_MAX_BYTES) {
          process.stderr.write(`opsvorn-scan: ${file} is too large (${fmtBytes(gz.length)} compressed)\n`);
          return EXIT.usage;
        }
        info(`Importing ${file} (${fmtBytes(data.length)})`);
        const res = await request('POST', '/sarif', { query: { ...query, wait: 0 }, body: gz, type: 'application/gzip', timeoutMs: 120_000 });
        scans.push(...res.scans);
      }
    }
    info(`Queued ${scans.length === 1 ? 'scan' : 'scans'} ${scans.map((s) => s.id).join(', ')}`);
    if (!wait) {
      if (format === 'json') out(JSON.stringify({ scans, gate: null }, null, 2));
      return EXIT.passed;
    }
    if (!gate || gate.status === 'pending' || policy) {
      info('Waiting for results…');
      gate = await waitForGate(request, meta, scans, policy, deadline);
    }
  } catch (err) {
    process.stderr.write(`opsvorn-scan: ${err.message}\n`);
    return EXIT.error;
  }
  if (!gate) {
    process.stderr.write(`opsvorn-scan: no result after ${Math.round(timeoutMs / 1000)} s; the scan is still running on the server\n`);
    return EXIT.error;
  }

  if (opts.checkRun) writeFileSync(opts.checkRun, `${JSON.stringify(gate.checkRun, null, 2)}\n`);
  if (opts.comment) writeFileSync(opts.comment, gate.comment ?? '');
  if (format === 'json') out(JSON.stringify(gate, null, 2));
  else if (format === 'markdown') out(gate.comment ?? '');
  else {
    printText(gate, base, out);
    if (format === 'github') printGitHub(gate, env);
  }
  if (gate.status === 'failed' && !gate.violations?.length && /^Scan failed/.test(gate.summary ?? '')) return EXIT.error;
  if (gate.status === 'failed' && !opts.noFail) return EXIT.failed;
  return EXIT.passed;
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`opsvorn-scan: ${err?.stack ?? err}\n`);
      process.exitCode = EXIT.error;
    },
  );
}
