// Copy-paste setups for a private-location runner, downloaded from the workspace as one archive (GET
// /install/opsvorn-runner.tgz): the same settings everywhere, so the snippets only differ in how the
// process is kept running.

export interface RunnerSetup {
  url: string;
  /** The real token right after it was issued, otherwise a placeholder. */
  token: string;
  locationId: string;
  locationName: string;
  /** Checks at once. */
  checks: number;
  /** Load tests, RPA bots and synthetic test runs at once (0 = none). */
  tasks: number;
}

export const TOKEN_PLACEHOLDER = 'vgr_your_runner_token';

/** Node.js with Chromium and its system libraries. The version has to match the runner's playwright-core. */
export const BROWSER_IMAGE = 'mcr.microsoft.com/playwright:v1.58.2-noble';

const DIR = '/opt/opsvorn-runner';

/** Memory for a container: Node and the check loop, plus about 512 MiB per concurrent browser task. */
export function memoryLimit(tasks: number): string {
  return `${Math.max(1, Math.ceil((512 + 512 * tasks) / 1024))}Gi`;
}

const archive = (s: RunnerSetup) => `${s.url}/install/opsvorn-runner.tgz`;

const settings = (s: RunnerSetup): Array<[name: string, value: string | number]> => [
  ['OPSVORN_URL', s.url],
  ['OPSVORN_RUNNER_TOKEN', s.token],
  ['OPSVORN_RUNNER_CONCURRENCY', s.checks],
  ['OPSVORN_RUNNER_TASK_CONCURRENCY', s.tasks],
];

export function dockerSnippet(s: RunnerSetup): string {
  return [
    '# Build the image once. It includes Chromium for browser tests and bots',
    `docker build -t opsvorn-runner ${archive(s)}`,
    '',
    `docker run -d --name opsvorn-runner-${s.locationId} --restart unless-stopped --shm-size 1g \\`,
    ...settings(s).map(([name, value]) => `  -e ${name}=${value} \\`),
    '  opsvorn-runner',
  ].join('\n');
}

export function composeSnippet(s: RunnerSetup): string {
  return [
    'services:',
    '  opsvorn-runner:',
    '    image: opsvorn-runner',
    '    restart: unless-stopped',
    '    shm_size: 1gb',
    '    environment:',
    ...settings(s).map(([name, value]) => `      ${name}: ${typeof value === 'number' ? `"${value}"` : value}`),
  ].join('\n');
}

export function kubernetesSnippet(s: RunnerSetup): string {
  const name = `opsvorn-runner-${s.locationId}`;
  const labels = `{ app: opsvorn-runner, location: ${s.locationId} }`;
  return `apiVersion: v1
kind: Secret
metadata:
  name: ${name}
stringData:
  OPSVORN_RUNNER_TOKEN: ${s.token}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  labels: ${labels}
spec:
  # Jobs are leased, so replicas share the work and cover for each other.
  replicas: 2
  selector:
    matchLabels: ${labels}
  template:
    metadata:
      labels: ${labels}
    spec:
      initContainers:
        - name: download
          image: ${BROWSER_IMAGE}
          command: [sh, -c, "curl -fsSL ${archive(s)} | tar -xz -C /runner"]
          volumeMounts:
            - { name: runner, mountPath: /runner }
      containers:
        - name: runner
          image: ${BROWSER_IMAGE}
          command: [node, /runner/opsvorn-runner.mjs]
          env:
            - { name: OPSVORN_URL, value: "${s.url}" }
            - { name: OPSVORN_RUNNER_CONCURRENCY, value: "${s.checks}" }
            - { name: OPSVORN_RUNNER_TASK_CONCURRENCY, value: "${s.tasks}" }
            - { name: OPSVORN_RUNNER_HOST_METRICS, value: "false" }
            - name: OPSVORN_HOSTNAME
              valueFrom: { fieldRef: { fieldPath: metadata.name } }
          envFrom:
            - secretRef: { name: ${name} }
          resources:
            requests: { cpu: 250m, memory: 512Mi }
            limits: { memory: ${memoryLimit(s.tasks)} }
          volumeMounts:
            - { name: runner, mountPath: /runner }
            - { name: shm, mountPath: /dev/shm }
      volumes:
        - name: runner
          emptyDir: {}
        - name: shm
          emptyDir: { medium: Memory, sizeLimit: 1Gi }`;
}

export function nodeSnippet(s: RunnerSetup): string {
  return [
    'mkdir -p opsvorn-runner && cd opsvorn-runner',
    `curl -fsSL ${archive(s)} | tar -xz`,
    '',
    '# Chromium, for browser tests and bots. On Linux, run this with sudo and add --with-deps',
    'node opsvorn-runner.mjs install-browser',
    '',
    ...settings(s).map(([name, value]) => `${name}=${value} \\`),
    'node opsvorn-runner.mjs',
  ].join('\n');
}

export function envFile(s: RunnerSetup): string {
  return [
    ...settings(s).map(([name, value]) => `${name}=${value}`),
    '# Use an installed Chrome or Chromium instead of the downloaded one',
    '# OPSVORN_BROWSER_PATH=/usr/bin/chromium',
    '# Tags for this host under Infrastructure',
    `# OPSVORN_HOST_TAGS=location:${s.locationId}`,
  ].join('\n');
}

export function systemdInstall(s: RunnerSetup): string {
  return `sudo useradd --system --home-dir ${DIR} --shell /usr/sbin/nologin opsvorn
sudo mkdir -p ${DIR} /etc/opsvorn
curl -fsSL ${archive(s)} | sudo tar -xz -C ${DIR}

# Chromium and its system libraries, for browser tests and bots
sudo node ${DIR}/opsvorn-runner.mjs install-browser --with-deps`;
}

export function systemdUnit(s: RunnerSetup): string {
  return `[Unit]
Description=Opsvorn runner (${s.locationName})
Wants=network-online.target
After=network-online.target

[Service]
User=opsvorn
WorkingDirectory=${DIR}
EnvironmentFile=/etc/opsvorn/runner.env
ExecStart=/usr/bin/env node opsvorn-runner.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target`;
}

export const SYSTEMD_COMMANDS = `sudo chmod 600 /etc/opsvorn/runner.env
sudo systemctl daemon-reload
sudo systemctl enable --now opsvorn-runner
journalctl -u opsvorn-runner -f`;

/** Downloads and starts a runner in the background of a CI job, then fetches the test CLI. */
const CI_RUNNER = [
  'mkdir -p opsvorn-runner',
  'curl -fsSL "$OPSVORN_URL/install/opsvorn-runner.tgz" | tar -xz -C opsvorn-runner',
  'node opsvorn-runner/opsvorn-runner.mjs > runner.log 2>&1 &',
];
const CI_CLI = 'curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" "$OPSVORN_URL/api/v1/synthetics/ci/cli.ts" -o opsvorn-synthetics.ts';

export function githubActionsSnippet(s: RunnerSetup): string {
  return `# .github/workflows/synthetics.yml
name: Synthetics
on: pull_request
jobs:
  synthetics:
    runs-on: ubuntu-latest
    env:
      OPSVORN_URL: ${s.url}
      OPSVORN_API_KEY: \${{ secrets.OPSVORN_API_KEY }}
      OPSVORN_RUNNER_TOKEN: \${{ secrets.OPSVORN_RUNNER_TOKEN }}
      OPSVORN_RUNNER_TASK_CONCURRENCY: ${Math.max(1, s.tasks)}
      OPSVORN_RUNNER_HOST_METRICS: false
      OPSVORN_BROWSER_PATH: /usr/bin/google-chrome
    steps:
      # Start the app under test here (it only exists inside this job), e.g. on port 8080.
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - name: Start an Opsvorn runner inside the job's network
        run: |
${CI_RUNNER.map((line) => `          ${line}`).join('\n')}
      - name: Run synthetic tests
        run: |
          ${CI_CLI}
          npx -y tsx opsvorn-synthetics.ts run --suite smoke --location ${s.locationId} \\
            --start-url http://localhost:8080 --junit reports/synthetics.xml
      - if: failure()
        run: cat runner.log`;
}

export function gitlabSnippet(s: RunnerSetup): string {
  return `# .gitlab-ci.yml (OPSVORN_API_KEY and OPSVORN_RUNNER_TOKEN as masked CI/CD variables)
synthetics:
  image: ${BROWSER_IMAGE}
  variables:
    OPSVORN_URL: ${s.url}
    OPSVORN_RUNNER_TASK_CONCURRENCY: "${Math.max(1, s.tasks)}"
    OPSVORN_RUNNER_HOST_METRICS: "false"
  script:
${CI_RUNNER.map((line) => `    - ${line}`).join('\n')}
    - >-
      ${CI_CLI}
    - npx -y tsx opsvorn-synthetics.ts run --suite smoke --location ${s.locationId} --start-url "$CI_ENVIRONMENT_URL" --junit synthetics.xml
  artifacts:
    when: always
    reports:
      junit: synthetics.xml`;
}
