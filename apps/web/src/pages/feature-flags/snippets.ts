// Code samples for the setup page and the "SDK key created" dialog. Plain strings, so that they can
// be checked outside the browser (the scan script runs as is in CI).

export function nodeSnippet(origin: string, flagKey: string): string {
  return `// curl -o opsvorn-flags.mjs ${origin}/flags/v1/sdk.mjs
import OpsvornFlags from './opsvorn-flags.mjs';

const flags = OpsvornFlags.createClient({ url: '${origin}', sdkKey: process.env.OPSVORN_FLAGS_KEY });
await flags.ready();

// Server keys evaluate locally: no network call per check.
const context = { targetingKey: user.id, plan: user.plan, country: user.country };
if (flags.getBooleanValue('${flagKey}', false, context)) {
  // new code path
}

// Experiment metrics: an event for this user, with an optional value.
flags.track('checkout_completed', { context, value: order.total });

// Send the remaining exposures and events before exiting.
process.on('SIGTERM', () => flags.close());`;
}

export function browserSnippet(origin: string, flagKey: string, sdkKey = 'vgf_cli_…'): string {
  return `<script src="${origin}/flags/v1/sdk.js"></script>
<script>
  const flags = OpsvornFlags.createClient({
    url: '${origin}',
    sdkKey: '${sdkKey}',
    context: { targetingKey: currentUser.id, plan: currentUser.plan },
  });

  flags.ready().then(render);
  // Targeting changes in Opsvorn arrive over a stream.
  flags.on('change', render);

  function render() {
    document.getElementById('new-feature').hidden = !flags.getBooleanValue('${flagKey}', false);
  }

  // After sign-in: await flags.setContext({ targetingKey: user.id, plan: user.plan });
</script>`;
}

export function openFeatureSnippet(origin: string, flagKey: string): string {
  return `import { OpenFeature } from '@openfeature/server-sdk';
import OpsvornFlags from './opsvorn-flags.mjs'; // ${origin}/flags/v1/sdk.mjs

await OpenFeature.setProviderAndWait(
  new OpsvornFlags.OpenFeatureProvider({ url: '${origin}', sdkKey: process.env.OPSVORN_FLAGS_KEY }),
);

const client = OpenFeature.getClient();
const enabled = await client.getBooleanValue('${flagKey}', false, { targetingKey: user.id, plan: user.plan });

// Browsers: the same provider with a client key and @openfeature/web-sdk.`;
}

export function ofrepSnippet(origin: string, flagKey: string): string {
  return `# One flag
curl -X POST ${origin}/ofrep/v1/evaluate/flags/${flagKey} \\
  -H "Authorization: Bearer $OPSVORN_FLAGS_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{"context": {"targetingKey": "user-42", "plan": "pro"}}'

# Every flag the key can see (send If-None-Match with the last ETag to poll cheaply)
curl -X POST ${origin}/ofrep/v1/evaluate/flags \\
  -H "Authorization: Bearer $OPSVORN_FLAGS_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{"context": {"targetingKey": "user-42"}}'`;
}

/** A dependency-free Node script that finds flag keys in a git checkout and uploads the matches. */
export function scanScript(origin: string): string {
  return `// Uploads where each feature flag is used in this repository to Opsvorn.
// Run from the repository root: OPSVORN_API_KEY=vgl_… node scripts/scan-flags.mjs
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

const url = process.env.OPSVORN_URL ?? '${origin}';
const headers = { authorization: \`Bearer \${process.env.OPSVORN_API_KEY}\`, 'content-type': 'application/json' };
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 << 20 });

const res = await fetch(\`\${url}/api/v1/flags?archived=1\`, { headers });
if (!res.ok) throw new Error(\`Listing flags failed: HTTP \${res.status}\`);
const { flags } = await res.json();

// Flag keys appear in code as string literals: 'key', "key" or \`key\`.
const quoted = (key) => [\`'\${key}'\`, \`"\${key}"\`, \`\\\`\${key}\\\`\`];
const patterns = flags.flatMap((f) => quoted(f.key).flatMap((q) => ['-e', q]));
let out = '';
try {
  if (patterns.length) out = git('grep', '-n', '-I', '-F', ...patterns);
} catch (err) {
  if (err.status !== 1) throw err; // 1: nothing found
}

const refs = [];
for (const line of out.split('\\n')) {
  const m = /^(.+?):(\\d+):(.*)$/.exec(line);
  if (!m) continue;
  for (const f of flags) {
    if (quoted(f.key).some((q) => m[3].includes(q))) refs.push({ flagKey: f.key, path: m[1], line: Number(m[2]), snippet: m[3].trim().slice(0, 500) });
  }
}

const upload = await fetch(\`\${url}/api/v1/flags/code-refs\`, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    repository: process.env.GITHUB_REPOSITORY ?? basename(process.cwd()),
    branch: process.env.GITHUB_REF_NAME ?? git('rev-parse', '--abbrev-ref', 'HEAD').trim(),
    commit: process.env.GITHUB_SHA ?? git('rev-parse', 'HEAD').trim(),
    refs: refs.slice(0, 20000),
  }),
});
if (!upload.ok) throw new Error(\`Upload failed: HTTP \${upload.status} \${await upload.text()}\`);
const { stored } = await upload.json();
console.log(\`Uploaded \${stored} references to \${flags.length} flags\`);`;
}

export function scanWorkflow(origin: string): string {
  return `name: Flag code references
on:
  push:
    branches: [main]
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: node scripts/scan-flags.mjs
        env:
          OPSVORN_URL: ${origin}
          OPSVORN_API_KEY: \${{ secrets.OPSVORN_API_KEY }}`;
}
