// @ts-check
'use strict';

// Source code integration: the repository URL and commit of the running code, from configuration
// (OPSVORN_GIT_* / DD_GIT_*), else package.json `repository` / .git/config and .git/HEAD in the
// app root. Credentials in URLs are always removed.

const fs = require('fs');
const path = require('path');

/** @param {string} file */
function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Normalizes git remote forms to an https URL without credentials or `.git`.
 * @param {string | undefined} raw
 * @returns {string | undefined}
 */
function normalizeRepoUrl(raw) {
  if (!raw || typeof raw !== 'string') return undefined;
  let s = raw.trim();
  if (!s) return undefined;
  const shorthand = /^(github|gitlab|bitbucket):([\w.-]+\/[\w.-]+)$/.exec(s);
  if (shorthand) {
    const host = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' }[/** @type {'github'} */ (shorthand[1])];
    s = `https://${host}/${shorthand[2]}`;
  } else if (/^[\w.-]+\/[\w.-]+$/.test(s)) {
    s = `https://github.com/${s}`;
  }
  s = s.replace(/^git\+/, '').replace(/^(?:ssh|git):\/\//, 'https://');
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/.exec(s);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${scp[1]}/${scp[2]}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
    u.username = '';
    u.password = '';
    u.port = u.protocol === 'https:' ? '' : u.port;
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\.git\/?$/, '').replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

/** @param {string} root @returns {string | undefined} */
function gitDir(root) {
  const dot = path.join(root, '.git');
  try {
    const st = fs.statSync(dot);
    if (st.isDirectory()) return dot;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(read(dot) ?? '');
      if (m) return path.resolve(root, m[1].trim());
    }
  } catch {
    // no repository
  }
  return undefined;
}

/** @param {string} dir */
function commonDir(dir) {
  const c = read(path.join(dir, 'commondir'));
  return c ? path.resolve(dir, c.trim()) : dir;
}

/** @param {string} dir @param {string} ref */
function resolveRef(dir, ref) {
  for (const base of [dir, commonDir(dir)]) {
    const v = read(path.join(base, ref));
    if (v && /^[0-9a-f]{40,64}\s*$/.test(v)) return v.trim();
  }
  const packed = read(path.join(commonDir(dir), 'packed-refs'));
  if (packed) {
    for (const line of packed.split('\n')) {
      const [sha, name] = line.trim().split(' ');
      if (name === ref && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
    }
  }
  return undefined;
}

/** @param {string} root */
function gitHead(root) {
  const dir = gitDir(root);
  if (!dir) return undefined;
  const head = read(path.join(dir, 'HEAD'))?.trim();
  if (!head) return undefined;
  if (/^[0-9a-f]{40,64}$/.test(head)) return head;
  const m = /^ref:\s*(.+)$/.exec(head);
  return m ? resolveRef(dir, m[1].trim()) : undefined;
}

/** @param {string} root */
function gitRemote(root) {
  const dir = gitDir(root);
  if (!dir) return undefined;
  const config = read(path.join(commonDir(dir), 'config'));
  if (!config) return undefined;
  const m = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config);
  return m ? m[1] : undefined;
}

/** Work tree root of the first repository at or above `start`. @param {string} start */
function findGitRoot(start) {
  let dir = start;
  for (let i = 0; i < 32; i++) {
    if (gitDir(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/**
 * @param {{ gitRepositoryUrl?: string, gitCommitSha?: string, appRoot: string }} config
 * @param {Record<string, any> | undefined} pkg the app's package.json
 * @returns {{ url?: string, sha?: string, root?: string }}
 */
function detectVcs(config, pkg) {
  const root = findGitRoot(config.appRoot);
  let url = normalizeRepoUrl(config.gitRepositoryUrl);
  let sha = config.gitCommitSha && /^[0-9a-f]{7,64}$/i.test(config.gitCommitSha.trim()) ? config.gitCommitSha.trim().toLowerCase() : undefined;
  if (!url && pkg) {
    const repo = pkg.repository;
    url = normalizeRepoUrl(typeof repo === 'string' ? repo : repo && typeof repo === 'object' ? repo.url : undefined);
  }
  if (!url && root) url = normalizeRepoUrl(gitRemote(root));
  if (!sha && root) sha = gitHead(root);
  /** @type {{ url?: string, sha?: string, root?: string }} */
  const out = {};
  if (url) out.url = url;
  if (sha) out.sha = sha;
  if (root) out.root = root;
  return out;
}

module.exports = { detectVcs, normalizeRepoUrl, gitHead, gitRemote, findGitRoot };
