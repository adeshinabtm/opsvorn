// Files customers download from their workspace (GET /install/<name>): agents, cloud templates and CI
// actions. They hold no secrets, so like the SDKs they need no sign-in. Only the names listed here can
// be requested.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tarGz } from '../sdk/node';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const GZIP = 'application/gzip';
const YAML = 'text/yaml; charset=utf-8';
const SHELL = 'text/x-shellscript; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';
/** Long enough that repeated downloads don't rebuild an archive, short enough to edit files in development. */
const KEEP_MS = 60_000;

/** A file or folder of the release, where it goes in the archive, and paths inside it to leave out. */
type Part = [source: string, target?: string, skip?: RegExp];
type Download = { type: string } & ({ file: string } | { archive: Part[] });

const DOWNLOADS: Record<string, Download> = {
  'agent.sh': { type: SHELL, file: 'deploy/agent/install.sh' },
  'opsvorn-agent.mjs': { type: JS, file: 'apps/server/dist/agent/opsvorn-agent.mjs' },
  'opsvorn-runner.tgz': {
    type: GZIP,
    archive: [
      ['deploy/runner'],
      ['apps/server/dist/runner'],
      // Forked by path, so they sit next to the bundle.
      ['apps/server/src/checks/browser-worker.mjs', 'browser-worker.mjs'],
      ['apps/server/src/rpa/regex-worker.mjs', 'regex-worker.mjs'],
      ['apps/server/src/rpa/bot-worker.mjs', 'bot-worker.mjs'],
      ['apps/server/src/loadtest/k6-worker.mjs', 'k6-worker.mjs'],
      // Without the trace viewer's UI and the type definitions.
      ['apps/server/node_modules/playwright-core', 'node_modules/playwright-core', /^(lib\/vite|types)\/|\.d\.ts$/],
    ],
  },
  'opsvorn-gpu.mjs': { type: JS, file: 'tools/opsvorn-gpu/opsvorn-gpu.mjs' },
  'kubernetes.yaml': { type: YAML, file: 'deploy/kubernetes/opsvorn-k8s.yaml' },
  'kubernetes-chart.tgz': { type: GZIP, archive: [['deploy/helm/opsvorn-k8s', 'opsvorn-k8s', /^ci\/|^\.gitignore$/]] },
  'gcp-terraform.tgz': { type: GZIP, archive: [['deploy/gcp/terraform']] },
  'azure.json': { type: 'application/json; charset=utf-8', file: 'deploy/azure/bicep/main.json' },
  'argocd-notifications.yaml': { type: YAML, file: 'deploy/argocd/opsvorn-notifications.yaml' },
  'flux-notifications.yaml': { type: YAML, file: 'deploy/flux/opsvorn-provider.yaml' },
  'github-action.tgz': { type: GZIP, archive: [['deploy/github-action']] },
  'gitops-action.tgz': { type: GZIP, archive: [['examples/github-action']] },
  'plugin-tools.tgz': { type: GZIP, archive: [['tools/create-opsvorn-plugin']] },
};

export const DOWNLOAD_NAMES = Object.keys(DOWNLOADS);

export interface DownloadFile {
  data: Buffer;
  type: string;
  etag: string;
}

async function entries([source, target = '', skip]: Part): Promise<Array<{ path: string; data: Buffer; mode: number }>> {
  const from = path.join(root, source);
  const names = (await stat(from)).isDirectory()
    ? (await readdir(from, { recursive: true, withFileTypes: true }))
        .filter((f) => f.isFile() && f.name !== '.DS_Store')
        .map((f) => path.relative(from, path.join(f.parentPath, f.name)).split(path.sep).join('/'))
        .filter((name) => !skip?.test(name))
        .sort()
    : [''];
  return Promise.all(
    names.map(async (name) => {
      const file = path.join(from, name);
      const executable = (await stat(file)).mode & 0o100;
      return { path: path.posix.join(target, name), data: await readFile(file), mode: executable ? 0o755 : 0o644 };
    }),
  );
}

async function build(d: Download): Promise<DownloadFile> {
  const data = 'file' in d ? await readFile(path.join(root, d.file)) : await tarGz((await Promise.all(d.archive.map(entries))).flat());
  return { data, type: d.type, etag: `"${createHash('sha256').update(data).digest('base64url')}"` };
}

const built = new Map<string, { at: number; file: Promise<DownloadFile> }>();

/** The download, or null when there is none by that name. Rejects when the release lacks its files. */
export async function download(name: string): Promise<DownloadFile | null> {
  if (!Object.hasOwn(DOWNLOADS, name)) return null;
  const known = built.get(name);
  if (known && Date.now() - known.at < KEEP_MS) return known.file;
  const file = build(DOWNLOADS[name]!);
  built.set(name, { at: Date.now(), file });
  file.catch(() => built.delete(name));
  return file;
}
