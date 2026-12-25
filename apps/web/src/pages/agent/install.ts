// Commands that install the Opsvorn Agent from the workspace itself. GET /install/agent.sh and
// /install/opsvorn-agent.mjs need no sign-in, so a command works on any machine that reaches the workspace.

export type AgentSystem = 'linux' | 'node' | 'windows';

export interface AgentLogFile {
  service: string;
  path: string;
}

export interface AgentSetup {
  url: string;
  /** The real key right after it was created, otherwise a placeholder. */
  key: string;
  env: string;
  tags: string[];
  logs: AgentLogFile[];
  journal: boolean;
  docker: boolean;
  /** Prometheus endpoints separated by commas, each optionally as name=address. */
  scrape: string;
}

export const KEY_PLACEHOLDER = 'vgi_your_ingest_key';

/** Address of the host on Docker's default network. */
export const DOCKER_ADDRESS = '172.17.0.1';

/** Why the agent would refuse this entry, or nothing. */
export function logFileProblem({ service, path }: AgentLogFile, system: AgentSystem): string | undefined {
  if (!path.trim()) return service.trim() ? 'Enter the path of the log file.' : undefined;
  if (/[,\n]/.test(path)) return 'A path cannot contain a comma. Add another log file instead.';
  if (system === 'windows' ? !/^[a-z]:[\\/]/i.test(path.trim()) : !path.trim().startsWith('/')) {
    return system === 'windows' ? 'Enter the full path, such as C:\\inetpub\\logs\\*.log.' : 'Enter the full path, starting with /.';
  }
  return undefined;
}

/** Why the agent would refuse one of these Prometheus endpoints, or nothing. */
export function scrapeProblem(value: string): string | undefined {
  const wrong = endpoints(value).find((entry) => !validEndpoint(entry));
  return wrong && `${wrong} is not a web address. Enter one like payments=http://localhost:9102/metrics.`;
}

const endpoints = (value: string) => value.split(/[,\s]+/).filter(Boolean);

function validEndpoint(entry: string): boolean {
  try {
    return /^https?:$/.test(new URL(entry.replace(/^[\w.-]+=/, '')).protocol);
  } catch {
    return false;
  }
}

/** The agent accepts letters, digits, dots, dashes and underscores in a service name. */
const serviceName = (value: string) => value.trim().replace(/[^\w.-]+/g, '-');

function settings(s: AgentSetup, system: AgentSystem): Array<[name: string, value: string]> {
  const logs = s.logs
    .filter((file) => file.path.trim() && !logFileProblem(file, system))
    .map(({ service, path }) => (service.trim() ? `${serviceName(service)}=${path.trim()}` : path.trim()));
  return [
    ['OPSVORN_URL', s.url],
    ['OPSVORN_INGEST_KEY', s.key],
    ['OPSVORN_ENV', s.env.trim() || 'production'],
    ['OPSVORN_TAGS', s.tags.join(',')],
    ['OPSVORN_LOG_FILES', logs.join(',')],
    ['OPSVORN_JOURNAL', system === 'linux' && s.journal ? 'true' : ''],
    ['OPSVORN_SCRAPE', endpoints(s.scrape).filter(validEndpoint).join(',')],
    ['OPSVORN_OTLP_HOST', system === 'linux' && s.docker ? DOCKER_ADDRESS : ''],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));
}

const quoted = (value: string) => (/^[\w./:@,=+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`);

/** Installs a systemd service. Running it again updates the agent and its settings. */
export function linuxCommand(s: AgentSetup): string {
  return [
    `curl -fsSL ${s.url}/install/agent.sh | sudo env \\`,
    ...settings(s, 'linux').map(([name, value]) => `  ${name}=${quoted(value)} \\`),
    '  sh',
  ].join('\n');
}

/** The installer with only the settings one kind of sender needs, written as NAME=value. */
export function linuxCommandWith(url: string, key: string, extra: string[]): string {
  const values = [`OPSVORN_URL=${url}`, `OPSVORN_INGEST_KEY=${key}`, ...extra].map((entry) => {
    const at = entry.indexOf('=') + 1;
    return `  ${entry.slice(0, at)}${quoted(entry.slice(at))} \\`;
  });
  return [`curl -fsSL ${url}/install/agent.sh | sudo env \\`, ...values, '  sh'].join('\n');
}

export const linuxUninstall = (url: string) => `curl -fsSL ${url}/install/agent.sh | sudo sh -s -- --uninstall`;

/** Runs in the foreground anywhere Node.js runs. */
export function nodeCommand(s: AgentSetup): string {
  return [
    `curl -fsSLO ${s.url}/install/opsvorn-agent.mjs`,
    '',
    ...settings(s, 'node').map(([name, value]) => `${name}=${quoted(value)} \\`),
    'node opsvorn-agent.mjs',
  ].join('\n');
}

/** A scheduled task that starts with Windows. Its settings are in a file only administrators can read. */
export function windowsCommand(s: AgentSetup): string {
  return [
    'mkdir -Force C:\\Opsvorn | cd',
    `Invoke-WebRequest ${s.url}/install/opsvorn-agent.mjs -UseBasicParsing -OutFile opsvorn-agent.mjs`,
    "@'",
    ...settings(s, 'windows').map(([name, value]) => `${name}=${value}`),
    "'@ | Set-Content agent.env -Encoding ascii",
    'icacls agent.env /inheritance:r /grant "*S-1-5-18:R" "*S-1-5-32-544:F"',
    '',
    '$run = New-ScheduledTaskAction -Execute (Get-Command node).Source -WorkingDirectory C:\\Opsvorn -Argument "--env-file=agent.env opsvorn-agent.mjs"',
    '$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)',
    'Register-ScheduledTask "Opsvorn Agent" -Force -User SYSTEM -Action $run -Settings $settings -Trigger (New-ScheduledTaskTrigger -AtStartup)',
    'Start-ScheduledTask "Opsvorn Agent"',
  ].join('\n');
}

/** Where an instrumented application sends its telemetry. */
export const APPLICATION_SETTINGS = `OTEL_SERVICE_NAME=checkout
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`;

export const EVENT_EXAMPLE = `curl http://127.0.0.1:4318/v1/events \\
  -H 'content-type: application/json' \\
  -d '{"title": "Deployed checkout 1.42.0", "service": "checkout"}'`;
