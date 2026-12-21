import type { AppsecSeverity, AttackRule, AttackRuleInfo } from './types';

// Attack detection over HTTP request telemetry (server spans and access logs). Payload rules look for
// injection patterns in the path, query parameters, selected headers and captured bodies; behavioral
// rules track login outcomes per client address over a sliding window.

export const RULES: Record<AttackRule, AttackRuleInfo> = {
  sqli: { id: 'sqli', name: 'SQL injection', severity: 'high', kind: 'payload', description: 'SQL syntax in request parameters: tautologies, UNION SELECT, stacked queries, time-based probes.' },
  xss: { id: 'xss', name: 'Cross-site scripting', severity: 'medium', kind: 'payload', description: 'HTML or JavaScript injection: script tags, event handlers, javascript: URLs.' },
  lfi: { id: 'lfi', name: 'Path traversal', severity: 'high', kind: 'payload', description: 'Directory traversal sequences or attempts to read system files (/etc/passwd, win.ini, php:// wrappers).' },
  cmdi: { id: 'cmdi', name: 'Command injection', severity: 'high', kind: 'payload', description: 'Shell metacharacters followed by commands, or shell interpreters invoked in parameters.' },
  ssrf: { id: 'ssrf', name: 'Server-side request forgery', severity: 'high', kind: 'payload', description: 'Parameters pointing at cloud metadata endpoints, loopback or private addresses, or non-HTTP URL schemes.' },
  jndi: { id: 'jndi', name: 'Log4Shell / JNDI injection', severity: 'critical', kind: 'payload', description: 'JNDI lookups (${jndi:ldap://…}), including obfuscated forms, anywhere in the request.' },
  ssti: { id: 'ssti', name: 'Template injection', severity: 'high', kind: 'payload', description: 'Server-side template expressions such as {{7*7}} or Jinja object traversal.' },
  scanner: { id: 'scanner', name: 'Security scanner', severity: 'low', kind: 'payload', description: 'User agents of vulnerability scanners and attack tools (sqlmap, nikto, nuclei…).' },
  recon: { id: 'recon', name: 'Sensitive file probe', severity: 'low', kind: 'payload', description: 'Requests for secrets and admin surfaces (/.env, /.git/config, actuator, phpMyAdmin). Medium when the response succeeded.' },
  credential_stuffing: { id: 'credential_stuffing', name: 'Credential stuffing', severity: 'high', kind: 'behavioral', description: 'Failed logins for many different accounts from one address within the detection window.' },
  brute_force: { id: 'brute_force', name: 'Brute force', severity: 'high', kind: 'behavioral', description: 'Many failed logins from one address within the detection window.' },
  account_takeover: { id: 'account_takeover', name: 'Account takeover', severity: 'critical', kind: 'behavioral', description: 'A successful login from an address that just failed repeatedly.' },
};

export const ruleName = (rule: string) => RULES[rule as AttackRule]?.name ?? rule;

// ------------------------------------------------------------------------------------------- samples

/** One HTTP request, from a server span or an access log line. */
export interface HttpSample {
  ts: number;
  ip: string;
  method: string | null;
  /** URL path, without the query string. */
  path: string | null;
  query: string | null;
  route: string | null;
  status: number | null;
  userAgent: string | null;
  userId: string | null;
  /** Other request headers worth inspecting (referer, x-forwarded-host, cookies…), lower-case names. */
  headers: Record<string, string>;
  /** Captured request body (only when the instrumentation records it). */
  body: string | null;
  /** Login outcome when the request is a login attempt. */
  login: { user: string | null; success: boolean } | null;
}

export interface PayloadMatch {
  rule: AttackRule;
  severity: AppsecSeverity;
  location: string;
  payload: string;
}

const MAX_VALUE = 2048;

/** URL-decodes up to three times (double and triple encoding), keeping undecodable input as is. */
export function decodeValue(raw: string): string {
  let v = raw.length > MAX_VALUE * 3 ? raw.slice(0, MAX_VALUE * 3) : raw;
  for (let i = 0; i < 3; i++) {
    if (!/%[0-9a-f]{2}|\+/i.test(v)) break;
    let next: string;
    try {
      next = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      next = v.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    }
    if (next === v) break;
    v = next;
  }
  return v
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_, h: string) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d{1,7});?/g, (_, d: string) => safeChar(Number(d)))
    .replace(/\\u([0-9a-f]{4})/gi, (_, h: string) => safeChar(parseInt(h, 16)))
    .slice(0, MAX_VALUE);
}

const safeChar = (n: number) => (n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '');

/** Query string to decoded (name, value) pairs. */
export function queryParams(query: string | null): Array<[string, string]> {
  if (!query) return [];
  const out: Array<[string, string]> = [];
  for (const part of query.replace(/^\?/, '').split('&').slice(0, 100)) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const name = decodeValue(eq < 0 ? part : part.slice(0, eq)).slice(0, 100);
    const value = eq < 0 ? '' : decodeValue(part.slice(eq + 1));
    out.push([name, value]);
  }
  return out;
}

/** Flattens a captured body (JSON, form-encoded or text) into (name, value) pairs. */
export function bodyParams(body: string | null): Array<[string, string]> {
  if (!body) return [];
  const text = body.slice(0, 64 * 1024).trim();
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const out: Array<[string, string]> = [];
      const walk = (v: unknown, path: string, depth: number) => {
        if (out.length >= 200 || depth > 8) return;
        if (typeof v === 'string') out.push([path || 'body', v.slice(0, MAX_VALUE)]);
        else if (typeof v === 'number' || typeof v === 'boolean') return;
        else if (Array.isArray(v)) v.slice(0, 50).forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
        else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1);
      };
      walk(JSON.parse(text), '', 0);
      return out;
    } catch {
      // not JSON after all
    }
  }
  if (/^[\w.%[\]-]+=[^&]*(&[\w.%[\]-]+=[^&]*)*$/.test(text)) return queryParams(text);
  return [['body', decodeValue(text)]];
}

// ------------------------------------------------------------------------------------- payload rules

const SQLI: RegExp[] = [
  /\bunion\b(?:\s+(?:all|distinct))?\s+select\b/i,
  /['"`)]\s*(?:or|and|\|\||&&)\s*\(?\s*['"]?[\w-]+['"]?\s*(?:=|<>|!=|like|<|>)\s*['"]?[\w-]+/i,
  /(?:^|\s|['")])(?:or|and)\s+\(?\s*(\d+)\s*=\s*\1\b/i,
  /\b(?:sleep|pg_sleep|benchmark|dbms_pipe\.receive_message)\s*\(\s*['"]?\d/i,
  /\bwaitfor\s+delay\s+['"]\d/i,
  /;\s*(?:drop|truncate|alter|create|delete|insert|update|shutdown|exec)\b\s+\w/i,
  /\b(?:information_schema|xp_cmdshell|sysobjects|pg_catalog\.\w|sqlite_master|load_file\s*\(|into\s+(?:out|dump)file)\b/i,
  /['"]\s*\)*\s*(?:--|#(?:\s|$)|\/\*)/,
  /\b(?:extractvalue|updatexml)\s*\(\s*\d/i,
];

const XSS: RegExp[] = [
  /<\s*\/?\s*script\b/i,
  /\bjavascript\s*:[^\s]/i,
  /\bvbscript\s*:/i,
  /<[^>]*\bon[a-z]{3,20}\s*=/i,
  /<\s*(?:iframe|object|embed|svg|math|base|meta|link|form|isindex)\b[^>]*>?/i,
  /\b(?:alert|prompt|confirm)\s*(?:\(|`)\s*(?:document|window|\d|['"`])/i,
  /\bdocument\s*\.\s*(?:cookie|domain|write)\b/i,
  /\bsrcdoc\s*=|\bformaction\s*=|expression\s*\(/i,
];

const LFI: RegExp[] = [
  /(?:\.\.[/\\]){2,}/,
  /(?:^|[/\\=])\.\.[/\\](?:etc|proc|windows|boot|var|usr|root|home)\b/i,
  /\/etc\/(?:passwd|shadow|group|hosts|issue)\b/i,
  /\/proc\/(?:self|\d+)\/(?:environ|cmdline|maps|fd)/i,
  /\b[a-z]:\\+(?:windows|winnt|boot\.ini)/i,
  /\bwin\.ini\b|\bboot\.ini\b|\bsystem32\\/i,
  /\b(?:php|zip|phar|expect|data|glob):\/\/(?:filter|input|stdin|text|\/)/i,
  /%c0%ae|%c1%9c|%e0%80%ae|\.\.%u2215|%252e%252e/i,
];

const CMDI: RegExp[] = [
  /(?:;|\||&&|\|\||`|\$\()\s*(?:cat|ls|id|whoami|uname|wget|curl|nc|ncat|netcat|bash|sh|zsh|python3?|perl|ruby|php|ping|nslookup|dig|sleep|echo|rm|chmod|chown|powershell|cmd|certutil|busybox|tftp|telnet|base64)\b/i,
  /\/bin\/(?:ba|z|da|k|c|tc)?sh\b|\/usr\/bin\/(?:env|python|perl)\b/i,
  /\bcmd(?:\.exe)?\s+\/[ck]\b|\bpowershell(?:\.exe)?\s+-(?:e|enc|c|command|nop)\b/i,
  /\$\{IFS\}|\$IFS\$\d/,
  /\b(?:nc|ncat|netcat)\s+(?:-e|-c)\s/i,
];

const SSTI: RegExp[] = [
  /\{\{\s*\d+\s*[*+]\s*['"]?\d+['"]?\s*\}\}/,
  /\$\{\s*\d+\s*[*+]\s*\d+\s*\}/,
  /<%=?\s*\d+\s*[*+]\s*\d+\s*%>/,
  /#\{\s*\d+\s*[*+]\s*\d+\s*\}/,
  /\{\{[^}]{0,200}(?:__class__|__mro__|__subclasses__|__globals__|__builtins__|__init__|config\.items|self\._templatereference|request\.application|lipsum|cycler|joiner|namespace\.__)[^}]{0,200}\}\}/i,
  /\{%[^%]{0,200}\b(?:import|popen|system|exec|subprocess)\b/i,
  /\$\{\s*(?:T\(java\.lang|new\s+java\.|Runtime\.getRuntime|#?request\.|#?context\.)/,
];

const SCANNER_UA =
  /\b(?:sqlmap|nikto|nmap|masscan|nuclei|acunetix|wpscan|dirbuster|dirb|gobuster|ffuf|feroxbuster|zgrab|nessus|openvas|w3af|whatweb|arachni|jaeles|wfuzz|hydra|appscan|netsparker|skipfish|commix|xsstrike|dalfox|joomscan|droopescan|interactsh|fimap|zmeu|morfeus|havij|paros|webinspect|qualys|burp(?:suite|collaborator)?|owasp[ _]?zap|zaproxy|httpx)\b/i;
const ATTACK_TOOL_UA = /\b(?:sqlmap|commix|havij|xsstrike|dalfox|hydra|fimap)\b/i;

const RECON_PATH =
  /(?:^|\/)(?:\.env(?:\.[\w-]+)?|\.git\/(?:config|HEAD|index|logs\/)|\.svn\/(?:entries|wc\.db)|\.hg\/|\.DS_Store|\.aws\/credentials|\.ssh\/(?:id_rsa|id_ed25519|authorized_keys)|\.htpasswd|\.htaccess|\.npmrc|\.dockercfg|\.docker\/config\.json|wp-config\.php(?:\.(?:bak|old|save|orig|txt))?|config\.php\.(?:bak|old)|web\.config|phpinfo\.php|server-status|server-info|xmlrpc\.php|wp-login\.php|wp-admin(?:\/|$)|phpmyadmin(?:\/|$)|pma(?:\/|$)|adminer\.php|actuator\/(?:env|heapdump|jolokia|gateway\/routes|mappings|configprops|threaddump|logfile)|_ignition\/execute-solution|vendor\/phpunit\/|cgi-bin\/|solr\/admin\/|manager\/html|jmx-console|invoker\/JMXInvokerServlet|console\/login\/LoginForm\.jsp|HNAP1|boaform\/|\.well-known\/\.\.|backup\.(?:sql|zip|tar\.gz)|dump\.sql|database\.sql|id_rsa(?:\.pub)?|credentials\.json|secrets\.ya?ml|docker-compose\.ya?ml|\.terraform\/|terraform\.tfstate)(?:(?<=\/)|(?=$|[/?#]))/i;

const METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'metadata', '100.100.100.200', 'fd00:ec2::254', 'instance-data', 'metadata.azure.com', '169.254.170.2']);

function ssrfHost(value: string): string | null {
  const v = value.trim();
  const scheme = /^([a-z][a-z0-9+.-]{1,15}):\/\//i.exec(v);
  if (!scheme) return null;
  const proto = scheme[1]!.toLowerCase();
  if (['gopher', 'dict', 'file', 'ldap', 'tftp', 'jar', 'netdoc', 'sftp'].includes(proto)) return `${proto}://`;
  if (!['http', 'https', 'ftp', 'ws', 'wss'].includes(proto)) return null;
  let host: string;
  try {
    host = new URL(v).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
  if (METADATA_HOSTS.has(host)) return host;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::' || host === '::1') return host;
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) return host;
  if (/^(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d+\.\d+$/.test(host)) return `private:${host}`;
  if (/^(?:0x[0-9a-f]+|\d{8,10})$/i.test(host)) return host;
  if (/\.(?:internal|local|nip\.io|xip\.io|sslip\.io)$/.test(host) && /\d/.test(host)) return host;
  return null;
}

/** Folds the obfuscations Log4Shell payloads use (${lower:j}, ${::-n}, ${env:X:-d}) back into plain text. */
export function deobfuscateJndi(s: string): string {
  let out = s;
  for (let i = 0; i < 8; i++) {
    const next = out.replace(/\$\{(?:(?:lower|upper)\s*:\s*|[^${}]*?:-)([^${}]*)\}/gi, '$1');
    if (next === out) break;
    out = next;
  }
  return out;
}

const JNDI = /\$\{\s*jndi\s*:|\bjndi\s*:\s*(?:ldaps?|rmi|dns|iiop|corba|nds|nis|https?):\/\//i;

const truncatePayload = (s: string) => (s.length > 300 ? `${s.slice(0, 300)}…` : s);

type Target = { location: string; value: string; kind: 'path' | 'param' | 'header' | 'ua' };

function check(rule: AttackRule, res: RegExp[], t: Target, out: PayloadMatch[]): boolean {
  for (const re of res) {
    const m = re.exec(t.value);
    if (m) {
      out.push({ rule, severity: RULES[rule].severity, location: t.location, payload: truncatePayload(t.value) });
      return true;
    }
  }
  return false;
}

/** Runs the payload rules over one request. At most one match per rule (the first location found). */
export function detectPayloads(s: Pick<HttpSample, 'path' | 'query' | 'userAgent' | 'headers' | 'body' | 'status'>): PayloadMatch[] {
  const targets: Target[] = [];
  const rawPath = s.path ?? '';
  if (rawPath) targets.push({ location: 'path', value: decodeValue(rawPath), kind: 'path' });
  for (const [name, value] of queryParams(s.query)) {
    if (value) targets.push({ location: `query:${name}`, value, kind: 'param' });
    if (name.length > 3 && /[<>'"(){};|`$]/.test(name)) targets.push({ location: 'query', value: name, kind: 'param' });
  }
  for (const [name, value] of bodyParams(s.body)) if (value) targets.push({ location: `body:${name}`, value, kind: 'param' });
  if (s.userAgent) targets.push({ location: 'header:user-agent', value: s.userAgent.slice(0, MAX_VALUE), kind: 'ua' });
  for (const [name, value] of Object.entries(s.headers)) if (value) targets.push({ location: `header:${name}`, value: decodeValue(value), kind: 'header' });

  const out: PayloadMatch[] = [];
  const seen = new Set<AttackRule>();
  const add = (rule: AttackRule, fn: () => boolean) => {
    if (!seen.has(rule) && fn()) seen.add(rule);
  };
  for (const t of targets) {
    add('jndi', () => {
      if (!/\$\{|jndi/i.test(t.value) || !JNDI.test(deobfuscateJndi(t.value))) return false;
      out.push({ rule: 'jndi', severity: 'critical', location: t.location, payload: truncatePayload(t.value) });
      return true;
    });
    if (t.kind === 'ua') {
      add('scanner', () => {
        const m = SCANNER_UA.exec(t.value);
        if (!m) return false;
        out.push({ rule: 'scanner', severity: ATTACK_TOOL_UA.test(t.value) ? 'medium' : 'low', location: t.location, payload: truncatePayload(t.value) });
        return true;
      });
    }
    if (t.kind === 'path') {
      add('recon', () => {
        if (!RECON_PATH.test(t.value)) return false;
        const ok = s.status !== null && s.status >= 200 && s.status < 300;
        out.push({ rule: 'recon', severity: ok ? 'medium' : 'low', location: t.location, payload: truncatePayload(t.value) });
        return true;
      });
    }
    add('lfi', () => check('lfi', LFI, t, out));
    if (t.kind !== 'ua') {
      add('sqli', () => check('sqli', SQLI, t, out));
      add('cmdi', () => check('cmdi', CMDI, t, out));
      add('ssti', () => check('ssti', SSTI, t, out));
    }
    add('xss', () => check('xss', XSS, t, out));
    if (t.kind === 'param') {
      add('ssrf', () => {
        const host = ssrfHost(t.value);
        if (!host) return false;
        const severity: AppsecSeverity = METADATA_HOSTS.has(host) ? 'critical' : host.startsWith('private:') ? 'medium' : 'high';
        out.push({ rule: 'ssrf', severity, location: t.location, payload: truncatePayload(t.value) });
        return true;
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------ login detection

const LOGIN_ROUTE = /(?:^|\/)(?:log-?in|sign-?in|sign_in|auth(?:enticate)?|sessions?|token)(?:\.json)?\/?$/i;

export function isLoginRequest(method: string | null, path: string | null, route: string | null): boolean {
  if ((method ?? '').toUpperCase() !== 'POST') return false;
  return LOGIN_ROUTE.test(route ?? '') || LOGIN_ROUTE.test((path ?? '').split('?')[0]!);
}

/** Login outcome from explicit attributes, else from the response status of a login request. */
export function loginOutcome(attrs: { success?: unknown; failure?: unknown }, status: number | null): boolean | null {
  if (attrs.success === true || attrs.success === 'true') return true;
  if (attrs.failure === true || attrs.failure === 'true' || attrs.success === false || attrs.success === 'false') return false;
  if (status === null) return null;
  if (status === 401 || status === 403 || status === 422 || status === 400) return false;
  if (status >= 200 && status < 400) return true;
  return null;
}

// ------------------------------------------------------------------------------- behavioral detection

export interface BehaviorConfig {
  windowMs: number;
  bruteForceThreshold: number;
  credentialStuffingUsers: number;
}

export interface LoginAttempt<R> {
  ts: number;
  user: string | null;
  success: boolean;
  ref: R;
}

export interface BehaviorMatch<R> {
  rule: 'brute_force' | 'credential_stuffing' | 'account_takeover';
  severity: AppsecSeverity;
  ip: string;
  /** Attempts that make up the evidence (new ones only: each attempt is reported once per rule). */
  attempts: Array<LoginAttempt<R>>;
  detail: string;
}

interface IpState<R> {
  attempts: Array<LoginAttempt<R> & { reported: Set<string> }>;
  last: number;
}

/**
 * Sliding-window login tracker per client address. Feed attempts in time order; returns detections.
 * State is in memory: a restart forgets at most one window of history.
 */
export class BehaviorTracker<R> {
  private ips = new Map<string, IpState<R>>();

  constructor(public config: BehaviorConfig) {}

  /** Number of addresses currently tracked (tests, housekeeping). */
  get size(): number {
    return this.ips.size;
  }

  observe(ip: string, attempt: LoginAttempt<R>): Array<BehaviorMatch<R>> {
    const cfg = this.config;
    let st = this.ips.get(ip);
    if (!st) {
      st = { attempts: [], last: 0 };
      this.ips.set(ip, st);
    }
    st.attempts.push({ ...attempt, reported: new Set() });
    st.last = Math.max(st.last, attempt.ts);
    const cutoff = st.last - cfg.windowMs;
    while (st.attempts.length && st.attempts[0]!.ts < cutoff) st.attempts.shift();
    if (st.attempts.length > 5000) st.attempts.splice(0, st.attempts.length - 5000);

    const failures = st.attempts.filter((a) => !a.success);
    const users = new Set(failures.map((a) => a.user).filter((u): u is string => !!u));
    const out: Array<BehaviorMatch<R>> = [];
    const report = (rule: BehaviorMatch<R>['rule'], list: typeof st.attempts, detail: string) => {
      const fresh = list.filter((a) => !a.reported.has(rule));
      if (!fresh.length) return;
      fresh.forEach((a) => a.reported.add(rule));
      out.push({ rule, severity: RULES[rule].severity, ip, attempts: fresh.map(({ reported: _r, ...a }) => a), detail });
    };
    const minutes = Math.round(cfg.windowMs / 60_000);
    if (users.size >= cfg.credentialStuffingUsers) {
      report('credential_stuffing', failures, `${failures.length} failed logins for ${users.size} accounts in ${minutes} min`);
    } else if (failures.length >= cfg.bruteForceThreshold) {
      report('brute_force', failures, `${failures.length} failed logins in ${minutes} min`);
    }
    const atoFailures = Math.max(3, Math.ceil(cfg.bruteForceThreshold / 4));
    if (attempt.success && failures.length >= atoFailures) {
      const priorForUser = attempt.user ? failures.filter((a) => a.user === attempt.user).length : 0;
      const last = st.attempts[st.attempts.length - 1]!;
      report('account_takeover', [last], `login succeeded${attempt.user ? ` for ${attempt.user}` : ''} after ${failures.length} failed attempts${priorForUser ? ` (${priorForUser} for this account)` : ''} from this address`);
    }
    return out;
  }

  /** Drops addresses with no attempt inside the window (relative to `now`). */
  prune(now: number): void {
    for (const [ip, st] of this.ips) if (st.last < now - this.config.windowMs) this.ips.delete(ip);
  }
}
