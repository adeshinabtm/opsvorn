// Copy-paste setups for a private-location runner (src/runner/agent.ts on the server): the same
// environment variables everywhere, so the snippets only differ in how the process is kept running.

export interface RunnerSetup {
  url: string;
  /** The real token right after it was issued, otherwise a placeholder. */
  token: string;
  locationId: string;
  locationName: string;
  image: string;
  /** VIGIL_RUNNER_CONCURRENCY: checks at once. */
  checks: number;
  /** VIGIL_RUNNER_TASK_CONCURRENCY: load tests, RPA bots and synthetic test runs at once (0 = none). */
  tasks: number;
}

export const TOKEN_PLACEHOLDER = 'vgr_your_runner_token';
export const DEFAULT_IMAGE = 'vigil';
export const AGENT_COMMAND = 'node --import tsx src/runner/agent.ts';

/** Memory for a container: Node and the check loop, plus about 512 MiB per concurrent browser task. */
export function memoryLimit(tasks: number): string {
  return `${Math.max(1, Math.ceil((512 + 512 * tasks) / 1024))}Gi`;
}

export function shellSnippet(s: RunnerSetup): string {
  return [
    '# In a checkout of the Opsvorn repository (Node.js 20+ and pnpm)',
    'pnpm install',
    '# Browser tests need Chromium, or set VIGIL_BROWSER_PATH to an installed one',
    'pnpm --filter @vigil/server exec playwright-core install chromium',
    '',
    `VIGIL_URL=${s.url} \\`,
    `VIGIL_RUNNER_TOKEN=${s.token} \\`,
    `VIGIL_RUNNER_CONCURRENCY=${s.checks} \\`,
    `VIGIL_RUNNER_TASK_CONCURRENCY=${s.tasks} \\`,
    'pnpm runner',
  ].join('\n');
}

export function envFile(s: RunnerSetup): string {
  return [
    `VIGIL_URL=${s.url}`,
    `VIGIL_RUNNER_TOKEN=${s.token}`,
    `VIGIL_RUNNER_CONCURRENCY=${s.checks}`,
    `VIGIL_RUNNER_TASK_CONCURRENCY=${s.tasks}`,
    '# VIGIL_BROWSER_PATH=/usr/bin/chromium',
    `# VIGIL_HOST_TAGS=location:${s.locationId}`,
  ].join('\n');
}

export function dockerSnippet(s: RunnerSetup): string {
  return [
    `docker run -d --name vigil-runner-${s.locationId} --restart unless-stopped --shm-size 1g \\`,
    `  -e VIGIL_URL=${s.url} \\`,
    `  -e VIGIL_RUNNER_TOKEN=${s.token} \\`,
    `  -e VIGIL_RUNNER_CONCURRENCY=${s.checks} \\`,
    `  -e VIGIL_RUNNER_TASK_CONCURRENCY=${s.tasks} \\`,
    `  ${s.image} ${AGENT_COMMAND}`,
  ].join('\n');
}

export function composeSnippet(s: RunnerSetup): string {
  return [
    'services:',
    '  vigil-runner:',
    `    image: ${s.image}`,
    `    command: [${AGENT_COMMAND.split(' ')
      .map((a) => JSON.stringify(a))
      .join(', ')}]`,
    '    restart: unless-stopped',
    '    shm_size: 1gb',
    '    environment:',
    `      VIGIL_URL: ${s.url}`,
    `      VIGIL_RUNNER_TOKEN: ${s.token}`,
    `      VIGIL_RUNNER_CONCURRENCY: "${s.checks}"`,
    `      VIGIL_RUNNER_TASK_CONCURRENCY: "${s.tasks}"`,
  ].join('\n');
}

export function kubernetesSnippet(s: RunnerSetup): string {
  const name = `vigil-runner-${s.locationId}`;
  const labels = `{ app: vigil-runner, location: ${s.locationId} }`;
  return `apiVersion: v1
kind: Secret
metadata:
  name: ${name}
stringData:
  VIGIL_RUNNER_TOKEN: ${s.token}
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
      containers:
        - name: runner
          image: ${s.image}
          command: [${AGENT_COMMAND.split(' ')
            .map((a) => JSON.stringify(a))
            .join(', ')}]
          env:
            - { name: VIGIL_URL, value: "${s.url}" }
            - { name: VIGIL_RUNNER_CONCURRENCY, value: "${s.checks}" }
            - { name: VIGIL_RUNNER_TASK_CONCURRENCY, value: "${s.tasks}" }
            - name: VIGIL_HOSTNAME
              valueFrom: { fieldRef: { fieldPath: metadata.name } }
          envFrom:
            - secretRef: { name: ${name} }
          resources:
            requests: { cpu: 250m, memory: 512Mi }
            limits: { memory: ${memoryLimit(s.tasks)} }
          volumeMounts:
            - { name: shm, mountPath: /dev/shm }
      volumes:
        - name: shm
          emptyDir: { medium: Memory, sizeLimit: 1Gi }`;
}

export function systemdUnit(s: RunnerSetup): string {
  return `[Unit]
Description=Opsvorn runner (${s.locationName})
Wants=network-online.target
After=network-online.target

[Service]
User=vigil
WorkingDirectory=/opt/vigil/apps/server
EnvironmentFile=/etc/vigil/runner.env
ExecStart=/usr/bin/env ${AGENT_COMMAND}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target`;
}

export const SYSTEMD_COMMANDS = `sudo chmod 600 /etc/vigil/runner.env
sudo systemctl daemon-reload
sudo systemctl enable --now vigil-runner
journalctl -u vigil-runner -f`;

/** The CI command line, downloaded from Vigil so pipelines need no checkout (GET /synthetics/ci/cli.ts). */
function cliDownload(indent: string): string {
  return `${indent}curl -fsSL -H "Authorization: Bearer $VIGIL_API_KEY" "$VIGIL_URL/api/v1/synthetics/ci/cli.ts" -o vigil-synthetics.ts`;
}

export function githubActionsSnippet(s: RunnerSetup): string {
  return `# .github/workflows/synthetics.yml
name: Synthetics
on: pull_request
jobs:
  synthetics:
    runs-on: ubuntu-latest
    env:
      VIGIL_URL: ${s.url}
      VIGIL_API_KEY: \${{ secrets.VIGIL_API_KEY }}
    steps:
      # Start the app under test here (it only exists inside this job), e.g. on port 8080.
      - name: Start an Opsvorn runner inside the job's network
        run: |
          docker run -d --name vigil-runner --network host --shm-size 1g \\
            -e VIGIL_URL -e VIGIL_RUNNER_TOKEN=\${{ secrets.VIGIL_RUNNER_TOKEN }} \\
            -e VIGIL_RUNNER_TASK_CONCURRENCY=${Math.max(1, s.tasks)} -e VIGIL_RUNNER_HOST_METRICS=false \\
            ${s.image} ${AGENT_COMMAND}
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - name: Run synthetic tests
        run: |
${cliDownload('          ')}
          npx -y tsx vigil-synthetics.ts run --suite smoke --location ${s.locationId} \\
            --start-url http://localhost:8080 --junit reports/synthetics.xml
      - if: always()
        run: docker rm -f vigil-runner`;
}

export function gitlabSnippet(s: RunnerSetup): string {
  return `# .gitlab-ci.yml (VIGIL_API_KEY and VIGIL_RUNNER_TOKEN as masked CI/CD variables)
synthetics:
  image: node:20
  services:
    - name: ${s.image}
      alias: vigil-runner
      command: [${AGENT_COMMAND.split(' ')
        .map((a) => JSON.stringify(a))
        .join(', ')}]
  variables:
    VIGIL_URL: ${s.url}
    VIGIL_RUNNER_TASK_CONCURRENCY: "${Math.max(1, s.tasks)}"
  script:
${cliDownload('    - ')}
    - npx -y tsx vigil-synthetics.ts run --suite smoke --location ${s.locationId} --start-url "$CI_ENVIRONMENT_URL" --junit synthetics.xml
  artifacts:
    when: always
    reports:
      junit: synthetics.xml`;
}
