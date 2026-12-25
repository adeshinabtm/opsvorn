// Certificates & domains: certificate inventory, TLS grading, expiry/change alerting, domain (RDAP)
// expiry and certificate transparency watch. API types and pure helpers shared by the server
// (telemetry/certs, api/certificates.ts) and the web UI (@shared/certs).
//
// Conventions: times are epoch milliseconds; serial numbers are lowercase hex without leading
// zeros; fingerprints are SHA-256, colon separated, upper case (Node's fingerprint256 format).

export const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------------------------
// Grades and statuses

export const CERT_GRADES = ['A+', 'A', 'B', 'C', 'D', 'F'] as const;
export type CertGrade = (typeof CERT_GRADES)[number];

/** Higher is better. */
export const GRADE_RANK: Record<CertGrade, number> = { 'A+': 5, A: 4, B: 3, C: 2, D: 1, F: 0 };

export function gradeFromScore(score: number): Exclude<CertGrade, 'A+'> {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 65) return 'C';
  if (score >= 50) return 'D';
  return 'F';
}

/** The worse of two grades. */
export function minGrade(a: CertGrade, b: CertGrade): CertGrade {
  return GRADE_RANK[a] <= GRADE_RANK[b] ? a : b;
}

export function isCertGrade(v: unknown): v is CertGrade {
  return typeof v === 'string' && (CERT_GRADES as readonly string[]).includes(v);
}

/** pending: never scanned; ok/warning/critical: graded (critical = expired, untrusted, F…); error: unreachable. */
export const CERT_STATUSES = ['pending', 'ok', 'warning', 'critical', 'error'] as const;
export type CertStatus = (typeof CERT_STATUSES)[number];

export const CERT_STATUS_LABELS: Record<CertStatus, string> = {
  pending: 'Pending',
  ok: 'Healthy',
  warning: 'Warning',
  critical: 'Critical',
  error: 'Unreachable',
};

export const CERT_SOURCES = ['manual', 'monitor', 'import', 'ct'] as const;
export type CertSource = (typeof CERT_SOURCES)[number];

export const CERT_SOURCE_LABELS: Record<CertSource, string> = {
  manual: 'Manual',
  monitor: 'Discovered from monitors',
  import: 'Imported',
  ct: 'Certificate transparency',
};

/**
 * https: also fetch HSTS over HTTP/1.1; tls: handshake only (SMTPS, LDAPS, custom ports). The rest
 * speak their protocol in plain text first and upgrade the connection (STARTTLS and friends).
 */
export const CERT_ENDPOINT_KINDS = ['https', 'tls', 'smtp', 'imap', 'pop3', 'ftp', 'ldap', 'xmpp', 'postgres', 'mysql'] as const;
export type CertEndpointKind = (typeof CERT_ENDPOINT_KINDS)[number];
export type StartTlsKind = Exclude<CertEndpointKind, 'https' | 'tls'>;

export const STARTTLS_KINDS: readonly StartTlsKind[] = ['smtp', 'imap', 'pop3', 'ftp', 'ldap', 'xmpp', 'postgres', 'mysql'];
export const isStartTlsKind = (kind: CertEndpointKind): kind is StartTlsKind => kind !== 'https' && kind !== 'tls';

export const CERT_ENDPOINT_KIND_LABELS: Record<CertEndpointKind, string> = {
  https: 'HTTPS',
  tls: 'TLS',
  smtp: 'SMTP STARTTLS',
  imap: 'IMAP STARTTLS',
  pop3: 'POP3 STLS',
  ftp: 'FTP AUTH TLS',
  ldap: 'LDAP StartTLS',
  xmpp: 'XMPP STARTTLS',
  postgres: 'PostgreSQL SSL',
  mysql: 'MySQL SSL',
};

/** The well-known port each STARTTLS kind listens on. */
export const STARTTLS_DEFAULT_PORTS: Record<StartTlsKind, number> = { smtp: 587, imap: 143, pop3: 110, ftp: 21, ldap: 389, xmpp: 5222, postgres: 5432, mysql: 3306 };

const HTTPS_PORTS = new Set([443, 4443, 8443, 9443]);
const STARTTLS_PORTS: Record<number, StartTlsKind> = { 25: 'smtp', 587: 'smtp', 143: 'imap', 110: 'pop3', 21: 'ftp', 389: 'ldap', 5222: 'xmpp', 5269: 'xmpp', 5432: 'postgres', 3306: 'mysql' };

/**
 * The probe kind a port most likely speaks: HTTPS on web ports, the plain-text protocol on
 * STARTTLS ports (SMTP 25/587, IMAP 143, Postgres 5432…), plain TLS elsewhere (SMTPS, IMAPS…).
 */
export const kindForPort = (port: number): CertEndpointKind => (HTTPS_PORTS.has(port) ? 'https' : (STARTTLS_PORTS[port] ?? 'tls'));

export const TLS_VERSIONS = ['TLSv1', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3'] as const;
export type TlsVersion = (typeof TLS_VERSIONS)[number];
export const TLS_VERSION_LABELS: Record<TlsVersion, string> = {
  TLSv1: 'TLS 1.0',
  'TLSv1.1': 'TLS 1.1',
  'TLSv1.2': 'TLS 1.2',
  'TLSv1.3': 'TLS 1.3',
};

// ---------------------------------------------------------------------------------------------
// Scan results

export interface CertificateInfo {
  /** Distinguished name, most specific last ("C=US, O=Acme, CN=shop.acme.com"). */
  subject: string;
  commonName: string | null;
  organization: string | null;
  issuer: string;
  issuerCommonName: string | null;
  issuerOrganization: string | null;
  serial: string;
  notBefore: number;
  notAfter: number;
  fingerprint256: string;
  /** DNS names and IP addresses from subjectAltName. */
  sans: string[];
  /** RSA | EC | Ed25519 | Ed448 | DSA | unknown. */
  keyType: string;
  keyBits: number | null;
  keyCurve: string | null;
  /** e.g. sha256WithRSAEncryption, ecdsa-with-SHA384 (or the dotted OID when unknown). */
  signatureAlgorithm: string;
  /** md5 | sha1 | sha256 | sha384 | sha512 | intrinsic (Ed25519/Ed448) | null. */
  signatureHash: string | null;
  isCA: boolean;
  selfSigned: boolean;
  ocspUrls: string[];
  caIssuerUrls: string[];
  /** CRL distribution points (absent on results scanned before CRL support). */
  crlUrls?: string[];
  pem: string;
}

export const CHAIN_ISSUES = ['incomplete', 'misordered', 'root_sent', 'extraneous', 'self_signed'] as const;
export type ChainIssue = (typeof CHAIN_ISSUES)[number];

export const CHAIN_ISSUE_LABELS: Record<ChainIssue, string> = {
  incomplete: 'Intermediate certificate missing',
  misordered: 'Chain sent out of order',
  root_sent: 'Root certificate sent (unnecessary)',
  extraneous: 'Extra certificates not in the path',
  self_signed: 'Self-signed certificate',
};

export interface CipherSupport {
  /** ECDHE/DHE key exchange accepted (TLS 1.2). TLS 1.3 always has forward secrecy. */
  forwardSecrecy: boolean | null;
  /** Static RSA key exchange accepted (no forward secrecy). */
  rsaKeyExchange: boolean | null;
  /** CBC-mode suites accepted. */
  cbc: boolean | null;
  /** Anonymous (aNULL) or NULL-encryption suites accepted. */
  anonymous: boolean | null;
}

export interface OcspInfo {
  /** The server stapled an OCSP response to the handshake. */
  stapled: boolean;
  status: 'good' | 'revoked' | 'unknown' | null;
  producedAt: number | null;
  nextUpdate: number | null;
  revokedAt: number | null;
  revocationReason: string | null;
  /** Why the status is unknown (responder unreachable, unparsable response…); null when not attempted. */
  error: string | null;
}

/** Revocation looked up in the CA's certificate revocation list (when OCSP gave no answer). */
export interface CrlInfo {
  url: string;
  status: 'good' | 'revoked' | null;
  thisUpdate: number | null;
  nextUpdate: number | null;
  revokedAt: number | null;
  revocationReason: string | null;
  /** The CRL signature was verified with the issuer's public key. */
  verified: boolean;
  /** Why the status is unknown (download failed, bad signature…). */
  error: string | null;
}

/**
 * The server left out its intermediate certificate: what the leaf's AIA "CA Issuers" URL gives,
 * which is how browsers repair such chains (curl, Java, Go, Python and most API clients do not).
 */
export interface AiaInfo {
  url: string;
  /** Downloaded issuer certificates, the leaf's issuer first. */
  fetched: CertificateInfo[];
  /** The leaf → fetched intermediates path ends at a trusted root. */
  completes: boolean;
  /** Root the completed path ends at. */
  root: string | null;
  error: string | null;
}

export interface HstsInfo {
  /** The raw Strict-Transport-Security header, null when absent. */
  header: string | null;
  maxAge: number | null;
  includeSubDomains: boolean;
  preload: boolean;
  /** Meets the hstspreload.org submission requirements (apex domain, ≥ 1 year, includeSubDomains, preload). */
  preloadReady: boolean;
  httpStatus: number | null;
  error: string | null;
}

export interface GradeItem {
  id: string;
  group: 'certificate' | 'protocol' | 'http';
  label: string;
  status: 'pass' | 'warn' | 'fail' | 'info';
  /** Short problem description for lists ("Expires in 5 days"); null when passing. */
  issue: string | null;
  /** Points deducted from 100. */
  impact: number;
  /** The best grade the endpoint can get while this item fails. */
  cap: CertGrade | null;
  detail: string;
}

export interface CertScanResult {
  at: number;
  /** A TLS session was established and a certificate received. */
  ok: boolean;
  error: string | null;
  durationMs: number;
  /** The IP address connected to. */
  address: string | null;
  /** The SNI name sent (null for IP targets). */
  servername: string | null;
  protocol: string | null;
  /** IANA cipher suite name. */
  cipher: string | null;
  alpn: string | null;
  /** e.g. X25519, P-256, DH 2048. */
  keyExchange: string | null;
  /** The chain validates against the trust store (system roots plus configured internal CAs). */
  trusted: boolean;
  /** OpenSSL verification code when untrusted (CERT_HAS_EXPIRED, UNABLE_TO_GET_ISSUER_CERT_LOCALLY…). */
  trustError: string | null;
  /** public: chains to a root in the public (Mozilla) store; internal: to a configured internal CA. */
  trustSource: 'public' | 'internal' | null;
  /** The certificate covers the hostname (SAN / CN match). */
  hostnameMatch: boolean;
  hostnameError: string | null;
  /** Trust path, leaf first, as completed by the verifier (may include a root from the trust store). */
  chain: CertificateInfo[];
  /** Fingerprints in the order the server sent them; null when not observable (TLS 1.3-only servers). */
  sentChain: string[] | null;
  chainIssues: ChainIssue[];
  /** Accepted protocol versions; null = could not be determined. */
  protocols: Record<TlsVersion, boolean | null>;
  ciphers: CipherSupport;
  ocsp: OcspInfo;
  /** CRL lookup; absent when OCSP answered (or on results scanned before CRL support). */
  crl?: CrlInfo | null;
  /** Chain repair via AIA; absent unless the server omits its intermediate. */
  aia?: AiaInfo | null;
  /** Null for plain TLS endpoints. */
  hsts: HstsInfo | null;
  grade: CertGrade | null;
  score: number | null;
  gradeItems: GradeItem[];
}

// ---------------------------------------------------------------------------------------------
// Inventory

export interface CertEndpoint {
  id: string;
  host: string;
  port: number;
  /** SNI override; '' = host. */
  servername: string;
  /** Connect to this address (optionally `:port`) instead of resolving host. */
  address: string | null;
  /** The private location chosen to scan it; null when none was. */
  locationId: string | null;
  /** The private location that scans it: the chosen one, or one its monitors run at. Null = Opsvorn. */
  scannedFrom: string | null;
  label: string | null;
  kind: CertEndpointKind;
  source: CertSource;
  monitorIds: string[];
  tags: string[];
  enabled: boolean;
  serviceId: string | null;
  serviceName: string | null;
  /** The service was set by hand; discovery does not overwrite it. */
  serviceLocked: boolean;
  status: CertStatus;
  grade: CertGrade | null;
  score: number | null;
  /** Short descriptions of the most important findings. */
  issues: string[];
  /** Why clients reject the certificate (revoked, hostname mismatch, untrusted); null when it validates. */
  trustProblem: string | null;
  notBefore: number | null;
  notAfter: number | null;
  fingerprint: string | null;
  serial: string | null;
  subject: string | null;
  issuer: string | null;
  protocol: string | null;
  lastScanAt: number | null;
  nextScanAt: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  /** Deepest expiry threshold (days) crossed; 0 = expired; null = none. */
  expiryLevel: number | null;
  lastChangeAt: number | null;
  /** Discovered endpoint whose monitors were all deleted. */
  orphaned: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CertSummary {
  total: number;
  enabled: number;
  byStatus: Record<CertStatus, number>;
  byGrade: Record<CertGrade, number>;
  expired: number;
  expiring7: number;
  expiring30: number;
  untrusted: number;
  nextExpiry: { id: string; host: string; port: number; notAfter: number } | null;
  issuers: Array<{ issuer: string; count: number }>;
  domains: { total: number; expiring30: number; expired: number; errors: number };
  ctOpen: number;
  changes7d: number;
}

export interface CertListResponse {
  endpoints: CertEndpoint[];
  summary: CertSummary;
}

export interface CertScanRun {
  id: string;
  /** First scan with this outcome. */
  at: number;
  /** Most recent scan with this outcome. */
  lastAt: number;
  /** Consecutive scans with an identical outcome. */
  count: number;
  ok: boolean;
  error: string | null;
  grade: CertGrade | null;
  score: number | null;
  fingerprint: string | null;
  serial: string | null;
  notAfter: number | null;
  issuer: string | null;
  protocol: string | null;
  durationMs: number;
}

export const CERT_CHANGE_KINDS = [
  'first_seen',
  'renewed',
  'replaced',
  'issuer_changed',
  'key_changed',
  'chain_broken',
  'chain_fixed',
  'grade_dropped',
  'grade_improved',
  'unreachable',
  'recovered',
] as const;
export type CertChangeKind = (typeof CERT_CHANGE_KINDS)[number];

export const CERT_CHANGE_LABELS: Record<CertChangeKind, string> = {
  first_seen: 'First seen',
  renewed: 'Renewed',
  replaced: 'Replaced unexpectedly',
  issuer_changed: 'Issuer changed',
  key_changed: 'Key changed',
  chain_broken: 'Trust broken',
  chain_fixed: 'Trust restored',
  grade_dropped: 'Grade dropped',
  grade_improved: 'Grade improved',
  unreachable: 'Unreachable',
  recovered: 'Reachable again',
};

export type CertChangeSeverity = 'info' | 'warning' | 'critical';

export interface CertChange {
  id: string;
  endpointId: string;
  host: string;
  port: number;
  at: number;
  kind: CertChangeKind;
  severity: CertChangeSeverity;
  /** Renewals inside the renewal window are expected; everything else deserves a look. */
  expected: boolean;
  title: string;
  detail: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface CertEndpointDetail {
  endpoint: CertEndpoint;
  result: CertScanResult | null;
  changes: CertChange[];
  history: CertScanRun[];
  monitors: Array<{ id: string; name: string; type: string }>;
  domain: CertDomain | null;
  /** Open alerts raised for this endpoint. */
  alerts: Array<{ id: number; summary: string; severity: string; status: string; createdAt: number }>;
}

export interface CertEndpointInput {
  host: string;
  port?: number;
  servername?: string;
  address?: string | null;
  locationId?: string | null;
  label?: string | null;
  kind?: CertEndpointKind;
  tags?: string[];
  enabled?: boolean;
  serviceId?: string | null;
}

export interface CertImportResult {
  created: number;
  existing: number;
  errors: Array<{ line: number; text: string; error: string }>;
  ids: string[];
}

// ---------------------------------------------------------------------------------------------
// Domains & certificate transparency

export const DOMAIN_STATUSES = ['pending', 'ok', 'warning', 'critical', 'error'] as const;
export type DomainStatus = (typeof DOMAIN_STATUSES)[number];

export interface CertDomain {
  id: string;
  domain: string;
  source: 'manual' | 'auto';
  serviceId: string | null;
  serviceName: string | null;
  status: DomainStatus;
  registrar: string | null;
  registeredAt: number | null;
  expiresAt: number | null;
  /** RDAP "last changed" event. */
  lastChangedAt: number | null;
  /** EPP status codes (client transfer prohibited, redemption period…). */
  statuses: string[];
  nameservers: string[];
  dnssec: boolean | null;
  rdapUrl: string | null;
  /** CAA "issue" values (CA domains allowed to issue), null when not looked up. */
  caa: string[] | null;
  lastCheckedAt: number | null;
  nextCheckAt: number | null;
  lastError: string | null;
  expiryLevel: number | null;
  /** Watch certificate transparency logs for new certificates. */
  watchCt: boolean;
  /** Issuer organisations expected for this domain (adds to CAA-derived ones). */
  allowedIssuers: string[];
  /** Issuers of the certificates its endpoints serve: the expectation when none are configured. */
  observedIssuers: string[];
  ctLastPolledAt: number | null;
  ctLastError: string | null;
  ctOpen: number;
  ctTotal: number;
  endpoints: number;
  createdAt: number;
}

const DOMAIN_STATUS_PROBLEMS: Array<{ codes: string[]; summary: string; severity: 'critical' | 'high' }> = [
  { codes: ['pendingdelete'], summary: 'is pending deletion', severity: 'critical' },
  { codes: ['redemptionperiod'], summary: 'is in its redemption period (expired, not yet released)', severity: 'critical' },
  { codes: ['clienthold', 'serverhold'], summary: 'is on hold and does not resolve', severity: 'critical' },
  { codes: ['inactive'], summary: 'is inactive (no nameservers delegated)', severity: 'high' },
];

/** The most serious registration status problem among RDAP/EPP status values, if any. */
export function domainStatusProblem(statuses: string[]): { code: string; summary: string; severity: 'critical' | 'high' } | null {
  const norm = statuses.map((s) => s.toLowerCase().replace(/[^a-z]/g, ''));
  for (const p of DOMAIN_STATUS_PROBLEMS) {
    const code = p.codes.find((c) => norm.includes(c));
    if (code) return { code, summary: p.summary, severity: p.severity };
  }
  return null;
}

/** A domain's health: expiry, registration status and lookup errors. */
export function domainStatusOf(
  d: { lastCheckedAt: number | null; expiresAt: number | null; statuses: string[]; lastError: string | null },
  now = Date.now(),
): DomainStatus {
  if (d.lastCheckedAt === null && d.expiresAt === null) return 'pending';
  const problem = domainStatusProblem(d.statuses);
  const left = d.expiresAt === null ? null : (d.expiresAt - now) / DAY_MS;
  if (problem?.severity === 'critical' || (left !== null && left <= 7)) return 'critical';
  if (problem || (left !== null && left <= 30)) return 'warning';
  if (d.lastError && d.expiresAt === null) return 'error';
  return 'ok';
}

export interface CertDomainInput {
  domain: string;
  serviceId?: string | null;
  watchCt?: boolean;
  allowedIssuers?: string[];
}

export const CT_FLAGS = ['unknown_cert', 'unexpected_issuer'] as const;
export type CtFlag = (typeof CT_FLAGS)[number];
export const CT_FLAG_LABELS: Record<CtFlag, string> = {
  unknown_cert: 'Not deployed on any scanned endpoint',
  unexpected_issuer: 'Unexpected issuer',
};

export type CtState = 'open' | 'acknowledged' | 'ok';

/** One attribute (O, CN…) of a distinguished name such as `C=US, O="Example, Inc.", CN=R3`. */
export function dnField(dn: string, field: string): string | null {
  const re = /(?:^|[,\n]\s*)([A-Za-z][A-Za-z0-9.]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^,\n]*)/g;
  for (let m = re.exec(dn); m; m = re.exec(dn)) {
    if (m[1]!.toUpperCase() === field.toUpperCase()) {
      const v = m[2]!.trim();
      const unq = v.startsWith('"') && v.endsWith('"') && v.length >= 2 ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v;
      return unq || null;
    }
  }
  return null;
}

/** Short issuer label: "Let's Encrypt R3" from `C=US, O=Let's Encrypt, CN=R3`. */
export function issuerLabel(dn: string): string {
  const o = dnField(dn, 'O');
  const cn = dnField(dn, 'CN');
  if (o && cn) {
    const brand = o.split(/[\s,.]+/)[0]!.toLowerCase();
    return brand && cn.toLowerCase().includes(brand) ? cn : `${o} ${cn}`;
  }
  return o ?? cn ?? (dn || 'Unknown issuer');
}

export interface CtEntry {
  id: string;
  domainId: string;
  domain: string;
  /** crt.sh certificate id. */
  logId: string;
  serial: string;
  issuer: string;
  commonName: string | null;
  names: string[];
  notBefore: number | null;
  notAfter: number | null;
  loggedAt: number | null;
  /** Endpoint currently serving this certificate. */
  seenEndpointId: string | null;
  seenHost: string | null;
  flags: CtFlag[];
  state: CtState;
  /** Recorded during the first poll of a domain (no notices). */
  baseline: boolean;
  firstSeenAt: number;
  acknowledgedBy: string | null;
  acknowledgedAt: number | null;
}

export interface CtListResponse {
  entries: CtEntry[];
  domains: Array<{ id: string; domain: string; watchCt: boolean; ctLastPolledAt: number | null; ctLastError: string | null }>;
}

// ---------------------------------------------------------------------------------------------
// Settings

export interface CertSettings {
  /** How often each endpoint is rescanned. */
  scanIntervalMinutes: number;
  /** Endpoints scanned in parallel. */
  concurrency: number;
  timeoutMs: number;
  /** Days-before-expiry thresholds that raise (and escalate) an alert. */
  thresholds: number[];
  domainThresholds: number[];
  /** Service paged for endpoints without one. */
  defaultServiceId: string | null;
  /** Notification channels told about unexpected changes and CT findings (no paging). */
  noticeChannelIds: string[];
  notifyOnChange: boolean;
  /** Page when a certificate stops validating (untrusted, hostname mismatch, revoked). */
  pageOnTrustFailure: boolean;
  /** Page when an endpoint's grade falls below this; null = never. */
  minGrade: CertGrade | null;
  /** Renewals within this many days of the old certificate's expiry are expected. */
  renewalWindowDays: number;
  /** Consecutive failed scans before an endpoint counts as unreachable. */
  unreachableAfter: number;
  autoDiscover: boolean;
  autoDiscoverDomains: boolean;
  rdapEnabled: boolean;
  rdapIntervalHours: number;
  rdapBootstrapUrl: string;
  ctEnabled: boolean;
  ctIntervalHours: number;
  ctBaseUrl: string;
  /** Extra trusted roots (PEM) for internal PKI. */
  extraCaPem: string;
  /** Scan history retention. */
  historyDays: number;
}

export const DEFAULT_CERT_SETTINGS: CertSettings = {
  scanIntervalMinutes: 360,
  concurrency: 4,
  timeoutMs: 10_000,
  thresholds: [30, 14, 7, 1],
  domainThresholds: [60, 30, 14, 7],
  defaultServiceId: null,
  noticeChannelIds: [],
  notifyOnChange: true,
  pageOnTrustFailure: true,
  minGrade: null,
  renewalWindowDays: 45,
  unreachableAfter: 3,
  autoDiscover: true,
  autoDiscoverDomains: true,
  rdapEnabled: true,
  rdapIntervalHours: 12,
  rdapBootstrapUrl: 'https://data.iana.org/rdap/dns.json',
  ctEnabled: true,
  ctIntervalHours: 6,
  ctBaseUrl: 'https://crt.sh',
  extraCaPem: '',
  historyDays: 90,
};

const clamp = (v: unknown, lo: number, hi: number, fallback: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback;
};

const thresholdList = (v: unknown, fallback: number[]): number[] => {
  if (!Array.isArray(v)) return fallback;
  const out = [...new Set(v.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x >= 1 && x <= 365).map(Math.round))];
  return out.sort((a, b) => b - a).slice(0, 8);
};

const strList = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()))] : [];

const url = (v: unknown, fallback: string): string => {
  if (typeof v !== 'string' || !/^https?:\/\/\S+$/i.test(v.trim())) return fallback;
  return v.trim().replace(/\/+$/, '');
};

/** Fills defaults and clamps every field; safe on partial or stale stored values. */
export function normalizeCertSettings(input: unknown): CertSettings {
  const s = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const d = DEFAULT_CERT_SETTINGS;
  return {
    scanIntervalMinutes: clamp(s.scanIntervalMinutes, 5, 7 * 24 * 60, d.scanIntervalMinutes),
    concurrency: clamp(s.concurrency, 1, 32, d.concurrency),
    timeoutMs: clamp(s.timeoutMs, 1000, 60_000, d.timeoutMs),
    thresholds: thresholdList(s.thresholds, d.thresholds),
    domainThresholds: thresholdList(s.domainThresholds, d.domainThresholds),
    defaultServiceId: typeof s.defaultServiceId === 'string' && s.defaultServiceId ? s.defaultServiceId : null,
    noticeChannelIds: strList(s.noticeChannelIds),
    notifyOnChange: typeof s.notifyOnChange === 'boolean' ? s.notifyOnChange : d.notifyOnChange,
    pageOnTrustFailure: typeof s.pageOnTrustFailure === 'boolean' ? s.pageOnTrustFailure : d.pageOnTrustFailure,
    minGrade: isCertGrade(s.minGrade) ? s.minGrade : null,
    renewalWindowDays: clamp(s.renewalWindowDays, 1, 365, d.renewalWindowDays),
    unreachableAfter: clamp(s.unreachableAfter, 1, 50, d.unreachableAfter),
    autoDiscover: typeof s.autoDiscover === 'boolean' ? s.autoDiscover : d.autoDiscover,
    autoDiscoverDomains: typeof s.autoDiscoverDomains === 'boolean' ? s.autoDiscoverDomains : d.autoDiscoverDomains,
    rdapEnabled: typeof s.rdapEnabled === 'boolean' ? s.rdapEnabled : d.rdapEnabled,
    rdapIntervalHours: clamp(s.rdapIntervalHours, 1, 24 * 7, d.rdapIntervalHours),
    rdapBootstrapUrl: url(s.rdapBootstrapUrl, d.rdapBootstrapUrl),
    ctEnabled: typeof s.ctEnabled === 'boolean' ? s.ctEnabled : d.ctEnabled,
    ctIntervalHours: clamp(s.ctIntervalHours, 1, 24 * 7, d.ctIntervalHours),
    ctBaseUrl: url(s.ctBaseUrl, d.ctBaseUrl),
    extraCaPem: typeof s.extraCaPem === 'string' ? s.extraCaPem.slice(0, 200_000) : '',
    historyDays: clamp(s.historyDays, 1, 3650, d.historyDays),
  };
}

// ---------------------------------------------------------------------------------------------
// Expiry

/** Fractional days until `ts` (negative once past). */
export function daysUntil(ts: number, now = Date.now()): number {
  return (ts - now) / DAY_MS;
}

/**
 * The deepest threshold crossed: 0 once expired, null while outside every threshold.
 * thresholds [30, 14, 7, 1] and 5 days left → 7.
 */
export function expiryLevel(notAfter: number, thresholds: number[], now = Date.now()): number | null {
  const left = daysUntil(notAfter, now);
  if (left <= 0) return 0;
  let level: number | null = null;
  for (const t of thresholds) if (left <= t && (level === null || t < level)) level = t;
  return level;
}

/** Severity of an expiry level: expired and the deepest threshold are critical, then high, warning, info. */
export function expirySeverity(level: number, thresholds: number[]): 'critical' | 'high' | 'warning' | 'info' {
  if (level <= 0) return 'critical';
  const asc = [...thresholds].sort((a, b) => a - b);
  const i = asc.indexOf(level);
  return (['critical', 'high', 'warning'] as const)[i] ?? (i < 0 ? 'warning' : 'info');
}

export function formatDaysLeft(notAfter: number | null, now = Date.now()): string {
  if (notAfter === null) return '—';
  const d = daysUntil(notAfter, now);
  if (d <= 0) {
    const ago = Math.floor(-d);
    return ago < 1 ? 'expired today' : `expired ${ago}d ago`;
  }
  if (d < 1) return `${Math.max(1, Math.round(d * 24))}h left`;
  return `${Math.floor(d)}d left`;
}

// ---------------------------------------------------------------------------------------------
// Hosts and domains

export function isIpAddress(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || (host.includes(':') && /^[0-9a-f:.]+$/i.test(host));
}

export function formatHostPort(host: string, port: number): string {
  const h = host.includes(':') ? `[${host}]` : host;
  return port === 443 ? h : `${h}:${port}`;
}

/** A hostname or IP literal. Wildcards are rejected: scan a concrete host. */
export function isValidHost(host: string): boolean {
  if (isIpAddress(host)) return true;
  return host.length <= 253 && /^(?!-)[a-z0-9-_]{1,63}(?<!-)(\.(?!-)[a-z0-9-_]{1,63}(?<!-))*\.?$/i.test(host);
}

/**
 * An endpoint's "connect to" override: a hostname or IP address with an optional port, such as
 * `10.0.4.12`, `lb.internal:8443` or `[2001:db8::7]:443`. Null when invalid.
 */
export function parseConnectAddress(value: string): { host: string; port: number | null } | null {
  const v = value.trim();
  if (!v) return null;
  let host = v;
  let port: string | undefined;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(v);
  if (bracketed) {
    host = bracketed[1]!;
    port = bracketed[2];
  } else if (v.includes(':') && v.indexOf(':') === v.lastIndexOf(':')) {
    [host, port] = v.split(':') as [string, string];
    if (!/^\d+$/.test(port)) return null;
  }
  const n = port === undefined ? null : Number(port);
  if (n !== null && (!Number.isInteger(n) || n < 1 || n > 65_535)) return null;
  if (!host || !isValidHost(host)) return null;
  return { host, port: n };
}

/** The stored form of a connect address: `host`, `host:port` or `[v6]:port`. */
export function formatConnectAddress(a: { host: string; port: number | null }): string {
  if (a.port === null) return a.host;
  return `${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`;
}

// Second-level registries common enough to matter; anything else falls back to "last two labels".
const MULTI_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'net.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.kr', 'or.kr',
  'com.br', 'net.br', 'org.br',
  'com.cn', 'net.cn', 'org.cn',
  'com.mx', 'com.ar', 'com.co', 'com.tr', 'com.sg', 'com.hk', 'com.tw', 'com.my', 'com.ph', 'com.pk',
  'co.in', 'net.in', 'org.in', 'firm.in',
  'co.za', 'org.za', 'co.il', 'co.id', 'or.id', 'co.th', 'in.th', 'com.vn', 'com.ng', 'com.eg', 'com.sa',
  'github.io', 'herokuapp.com', 'azurewebsites.net', 'cloudfront.net', 'vercel.app', 'netlify.app', 'pages.dev', 'web.app',
]);

/** TLDs that are never registered (RFC 2606/6761 and common internal names). */
export const SPECIAL_USE_TLDS = new Set(['test', 'example', 'invalid', 'localhost', 'local', 'internal', 'lan', 'intranet', 'corp', 'home', 'private', 'arpa']);

/** The registrable domain ("shop.acme.co.uk" → "acme.co.uk"); null for IPs and single labels. */
export function registrableDomain(host: string): string | null {
  const h = host.trim().toLowerCase().replace(/\.$/, '').replace(/^\*\./, '');
  if (!h || isIpAddress(h)) return null;
  const labels = h.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(lastTwo)) return labels.length >= 3 ? labels.slice(-3).join('.') : null;
  return lastTwo;
}

/** Registrable domain worth an RDAP lookup (skips .test, .local, .internal…). */
export function publicDomain(host: string): string | null {
  const d = registrableDomain(host);
  if (!d) return null;
  return SPECIAL_USE_TLDS.has(d.split('.').pop() ?? '') ? null : d;
}

export function normalizeDomain(input: string): string | null {
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '').replace(/^\*\./, '');
  if (!d || isIpAddress(d) || !d.includes('.') || !isValidHost(d)) return null;
  return d;
}

// ---------------------------------------------------------------------------------------------
// Bulk import

export interface ParsedImportLine {
  line: number;
  host: string;
  port: number;
  servername?: string;
  label?: string;
  kind: CertEndpointKind;
}

/** URL schemes accepted on import: the probe kind and the port when the URL has none. */
const IMPORT_SCHEMES: Record<string, { kind: CertEndpointKind; port: number }> = {
  https: { kind: 'https', port: 443 },
  wss: { kind: 'https', port: 443 },
  tls: { kind: 'tls', port: 443 },
  ssl: { kind: 'tls', port: 443 },
  smtps: { kind: 'tls', port: 465 },
  imaps: { kind: 'tls', port: 993 },
  pop3s: { kind: 'tls', port: 995 },
  ldaps: { kind: 'tls', port: 636 },
  ftps: { kind: 'tls', port: 990 },
  smtp: { kind: 'smtp', port: 587 },
  imap: { kind: 'imap', port: 143 },
  pop3: { kind: 'pop3', port: 110 },
  ftp: { kind: 'ftp', port: 21 },
  ldap: { kind: 'ldap', port: 389 },
  xmpp: { kind: 'xmpp', port: 5222 },
  postgres: { kind: 'postgres', port: 5432 },
  postgresql: { kind: 'postgres', port: 5432 },
  mysql: { kind: 'mysql', port: 3306 },
};
/** Ports where the protocol starts with TLS right away, even when named with a STARTTLS scheme. */
const IMPLICIT_TLS_PORTS = new Set([465, 636, 990, 993, 995]);

/**
 * One endpoint per line: "host", "host:port", "https://host/path", "smtp://mail:587", "[::1]:8443",
 * or CSV "host,port,servername,label". Blank lines and lines starting with # are skipped.
 */
export function parseImportText(text: string): { entries: ParsedImportLine[]; errors: Array<{ line: number; text: string; error: string }> } {
  const entries: ParsedImportLine[] = [];
  const errors: Array<{ line: number; text: string; error: string }> = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    const t = raw.trim();
    if (!t || t.startsWith('#')) return;
    let host = '';
    let port = 443;
    let servername: string | undefined;
    let label: string | undefined;
    let kind: CertEndpointKind | null = null;
    const fail = (error: string) => errors.push({ line, text: t, error });
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
      let u: URL;
      try {
        u = new URL(t);
      } catch {
        return fail('Invalid URL');
      }
      const scheme = u.protocol.replace(':', '').toLowerCase();
      const known = IMPORT_SCHEMES[scheme];
      if (!known) return fail(`${scheme}:// has no TLS`);
      host = u.hostname.replace(/^\[|\]$/g, '');
      port = u.port ? Number(u.port) : known.port;
      kind = known.kind !== 'https' && known.kind !== 'tls' && IMPLICIT_TLS_PORTS.has(port) ? 'tls' : known.kind;
    } else if (t.includes(',')) {
      const [h, p, sni, ...rest] = t.split(',').map((x) => x.trim());
      host = (h ?? '').replace(/^\[|\]$/g, '');
      if (p) port = Number(p);
      if (sni) servername = sni;
      if (rest.length && rest.join(',').trim()) label = rest.join(',').trim();
    } else {
      const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(t);
      const hp = /^([^:\s]+)(?::(\d+))?$/.exec(t);
      if (v6) {
        host = v6[1]!;
        if (v6[2]) port = Number(v6[2]);
      } else if (hp) {
        host = hp[1]!;
        if (hp[2]) port = Number(hp[2]);
      } else if (isIpAddress(t)) {
        host = t;
      } else {
        return fail('Expected host, host:port, a URL or CSV');
      }
    }
    host = host.toLowerCase().replace(/\.$/, '');
    if (!host || !isValidHost(host)) return fail('Invalid hostname');
    if (!Number.isInteger(port) || port < 1 || port > 65535) return fail('Invalid port');
    kind ??= kindForPort(port);
    const key = `${host}|${port}|${servername ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ line, host, port, ...(servername ? { servername } : {}), ...(label ? { label } : {}), kind });
  });
  return { entries, errors };
}
