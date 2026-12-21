// Building blocks for the rule catalog: condition builders and shared programmatic checks.
import type { ConditionOp, PostureCondition, PostureEvidence, PostureProvider } from '../../../shared/posture';
import type { EvalResult, RuleDef, RuleInput } from '../types';

export const is = (path: string, value: unknown): PostureCondition => ({ path, op: 'eq', value });
export const op = (path: string, o: ConditionOp, value?: unknown): PostureCondition => (value === undefined ? { path, op: o } : { path, op: o, value });
export const all = (...c: PostureCondition[]): PostureCondition => ({ all: c });
export const any = (...c: PostureCondition[]): PostureCondition => ({ any: c });
export const none = (...c: PostureCondition[]): PostureCondition => ({ none: c });
export const every = (path: string, c: PostureCondition): PostureCondition => ({ path, every: c });
export const some = (path: string, c: PostureCondition): PostureCondition => ({ path, some: c });

const DAY = 86_400_000;
export const ago = (now: number, days: number): string => new Date(now - days * DAY).toISOString();
export const ageDays = (iso: unknown, now: number): number | null => {
  if (typeof iso !== 'string' || !iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor((now - t) / DAY) : null;
};

type Spec = Omit<RuleDef, 'provider'>;

const providerOf = (type: string): PostureProvider =>
  type.startsWith('aws.') ? 'aws' : type.startsWith('gcp.') ? 'gcp' : type.startsWith('azure.') ? 'azure' : 'kubernetes';

export const rule = (spec: Spec): RuleDef => ({ ...spec, provider: providerOf(spec.resourceType) });

export const pass = (evidence: PostureEvidence[] = []): EvalResult => ({ pass: true, evidence });
export const fail = (message: string, evidence: PostureEvidence[]): EvalResult => ({ pass: false, evidence, message });

export const fix = (console: string, cli?: string, terraform?: string) => ({ console, ...(cli ? { cli } : {}), ...(terraform ? { terraform } : {}) });

// ------------------------------------------------------------------------------------ network exposure

/** Normalized ingress rule shared by AWS security groups, GCP firewalls and Azure NSGs. */
export interface NetRule {
  name?: string;
  protocol: string;
  fromPort: number;
  toPort: number;
  source: string;
  world: boolean;
}

const ALL_PROTOCOLS = new Set(['all', '-1', '*', 'any']);

export const DB_PORTS: Record<number, string> = {
  1433: 'SQL Server',
  1521: 'Oracle',
  3306: 'MySQL',
  5432: 'PostgreSQL',
  5601: 'Kibana',
  6379: 'Redis',
  9042: 'Cassandra',
  9200: 'Elasticsearch',
  11211: 'Memcached',
  27017: 'MongoDB',
};

export const protoOf = (r: Pick<NetRule, 'protocol'>): string => {
  const p = String(r.protocol ?? '').toLowerCase();
  return ALL_PROTOCOLS.has(p) ? 'all' : p;
};

const portText = (r: NetRule): string => {
  if (protoOf(r) === 'all' || (r.fromPort <= 0 && r.toPort >= 65535)) return 'all ports';
  return r.fromPort === r.toPort ? `port ${r.fromPort}` : `ports ${r.fromPort}-${r.toPort}`;
};

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const ruleLabel = (r: NetRule, i: number): string => (r.name ? `rule "${r.name}"` : `ingress rule #${i + 1}`);

function exposure(input: RuleInput, match: (r: NetRule) => string | null, expected: string): EvalResult {
  const ingress = (Array.isArray(input.config.ingress) ? input.config.ingress : []) as NetRule[];
  const evidence: PostureEvidence[] = [];
  const messages: string[] = [];
  ingress.forEach((r, i) => {
    if (!r || !r.world) return;
    const what = match(r);
    if (!what) return;
    evidence.push({ path: `ingress[${i}]`, actual: { protocol: r.protocol, fromPort: r.fromPort, toPort: r.toPort, source: r.source }, expected });
    messages.push(`${what} open to ${r.source} via ${ruleLabel(r, i)}`);
  });
  if (!evidence.length) return pass();
  const first = messages[0]!;
  return fail(messages.length > 1 ? `${first} (and ${messages.length - 1} more)` : first, evidence);
}

/** Whether a rule reaches a port over one of the protocols (an all-protocol rule reaches every port). */
export const covers = (r: NetRule, port: number, protocols: string[] = ['tcp']): boolean => {
  const p = protoOf(r);
  if (p === 'all') return true;
  return protocols.includes(p) && r.fromPort <= port && port <= r.toPort;
};

/** Fails when any internet-wide ingress rule reaches one of the ports. */
export const worldPorts =
  (ports: number[], protocols: string[] = ['tcp']) =>
  (input: RuleInput): EvalResult =>
    exposure(
      input,
      (r) => {
        const hit = ports.find((port) => covers(r, port, protocols));
        if (hit === undefined) return null;
        const svc = DB_PORTS[hit];
        return protoOf(r) === 'all' ? `All traffic (including port ${hit})` : `Port ${hit} (${protoOf(r)}${svc ? `, ${svc}` : ''})`;
      },
      `no internet access to ${ports.length === 1 ? `port ${ports[0]}` : `ports ${ports.join(', ')}`}`,
    );

/** Fails when an internet-wide ingress rule allows every protocol or the full port range. */
export const worldAllTraffic = (input: RuleInput): EvalResult =>
  exposure(
    input,
    (r) => (protoOf(r) === 'all' || (r.fromPort <= 0 && r.toPort >= 65535) ? `All traffic (${portText(r)})` : null),
    'no rule allowing all traffic from the internet',
  );

/** Fails when an internet-wide ingress rule allows UDP. */
export const worldUdp = (input: RuleInput): EvalResult =>
  exposure(input, (r) => (protoOf(r) === 'udp' || protoOf(r) === 'all' ? `UDP ${portText(r)}` : null), 'no UDP access from the internet');

/**
 * Fails when an internet-wide ingress rule opens a port outside the allowed list. Ports in `covered`, and
 * all-traffic rules when `covered` is given, are left to the dedicated rules that report them.
 */
export const worldOtherPorts =
  (allowed: number[] = [80, 443], covered: number[] = []) =>
  (input: RuleInput): EvalResult =>
    exposure(
      input,
      (r) => {
        const p = protoOf(r);
        if (p === 'all') return covered.length ? null : 'All traffic';
        if (p !== 'tcp' && p !== 'udp') return null;
        if (covered.length && r.fromPort <= 0 && r.toPort >= 65535) return null;
        if (r.toPort - r.fromPort < 1000) {
          let unexpected = false;
          for (let port = r.fromPort; port <= r.toPort && !unexpected; port++) unexpected = !allowed.includes(port) && !covered.includes(port);
          if (!unexpected) return null;
        }
        return `${cap(portText(r))} (${p})`;
      },
      `only ports ${allowed.join(', ')} open to the internet`,
    );
