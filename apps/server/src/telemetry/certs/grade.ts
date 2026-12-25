// TLS grading: a score out of 100 minus deductions, capped by hard failures. Inspired by the
// SSL Labs rating guide but computed from Opsvorn's own scan.
//
//   F  expired / not yet valid, untrusted, hostname mismatch, revoked, RSA < 1024, MD5, anonymous suites
//   C  SHA-1 signatures in the chain, RSA < 2048
//   B  TLS 1.0/1.1 accepted, incomplete chain (when AIA lets browsers repair it), no forward secrecy
//   A+ an A with nothing failing, TLS 1.3, and (HTTPS) HSTS of at least 180 days

import {
  DAY_MS,
  GRADE_RANK,
  TLS_VERSION_LABELS,
  gradeFromScore,
  minGrade,
  type CertEndpointKind,
  type CertGrade,
  type CertScanResult,
  type CertStatus,
  type GradeItem,
  type TlsVersion,
} from '../../shared/certs';

const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const duration = (seconds: number) =>
  seconds >= 86_400 ? plural(Math.floor(seconds / 86_400), 'day') : seconds >= 3600 ? plural(Math.floor(seconds / 3600), 'hour') : seconds >= 60 ? plural(Math.floor(seconds / 60), 'minute') : plural(seconds, 'second');

const TRUST_ERRORS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: 'Self-signed certificate',
  SELF_SIGNED_CERT_IN_CHAIN: 'Chain ends in an untrusted root',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'Issued by an untrusted CA',
  UNABLE_TO_GET_ISSUER_CERT: 'Issued by an untrusted CA',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Intermediate certificate missing',
  CERT_HAS_EXPIRED: 'A certificate in the chain has expired',
  CERT_NOT_YET_VALID: 'A certificate in the chain is not yet valid',
  CERT_REVOKED: 'Revoked',
  CERT_SIGNATURE_FAILURE: 'Invalid signature in the chain',
  INVALID_CA: 'Invalid CA certificate in the chain',
  CERT_UNTRUSTED: 'Not trusted for server authentication',
};

export function describeTrustError(code: string | null): string {
  if (!code) return 'Untrusted';
  return TRUST_ERRORS[code] ?? `Untrusted (${code})`;
}

export interface Graded {
  grade: CertGrade;
  score: number;
  items: GradeItem[];
}

export function gradeScan(r: CertScanResult, kind: CertEndpointKind, now = Date.now()): Graded {
  const items: GradeItem[] = [];
  const add = (item: Omit<GradeItem, 'issue' | 'cap' | 'impact'> & Partial<Pick<GradeItem, 'issue' | 'cap' | 'impact'>>) =>
    items.push({ impact: 0, cap: null, issue: null, ...item });
  const leaf = r.chain[0];
  if (!r.ok || !leaf) return { grade: 'F', score: 0, items: [] };

  // ---------------------------------------------------------------- certificate
  const left = (leaf.notAfter - now) / DAY_MS;
  if (now > leaf.notAfter) {
    const ago = Math.floor(-left);
    add({ id: 'expiry', group: 'certificate', label: 'Validity', status: 'fail', cap: 'F', issue: 'Expired', detail: `Expired on ${day(leaf.notAfter)}${ago >= 1 ? ` (${plural(ago, 'day')} ago)` : ''}. Every client rejects it.` });
  } else if (now < leaf.notBefore) {
    add({ id: 'expiry', group: 'certificate', label: 'Validity', status: 'fail', cap: 'F', issue: 'Not yet valid', detail: `Not valid until ${day(leaf.notBefore)}; check the issuing system's clock.` });
  } else if (left <= 7) {
    const d = Math.max(0, Math.floor(left));
    add({ id: 'expiry', group: 'certificate', label: 'Validity', status: 'warn', impact: 15, issue: d < 1 ? 'Expires today' : `Expires in ${plural(d, 'day')}`, detail: `Expires on ${day(leaf.notAfter)}. Renew now.` });
  } else if (left <= 30) {
    const d = Math.floor(left);
    add({ id: 'expiry', group: 'certificate', label: 'Validity', status: 'warn', impact: 5, issue: `Expires in ${plural(d, 'day')}`, detail: `Expires on ${day(leaf.notAfter)}; renewal should be under way.` });
  } else {
    add({ id: 'expiry', group: 'certificate', label: 'Validity', status: 'pass', detail: `Valid until ${day(leaf.notAfter)} (${plural(Math.floor(left), 'day')} left).` });
  }

  const root = r.chain[r.chain.length - 1]!;
  const aia = leaf.caIssuerUrls.length > 0;
  if (r.trusted) {
    const rootName = root.commonName ?? root.organization ?? root.subject;
    add({
      id: 'trust',
      group: 'certificate',
      label: 'Chain of trust',
      status: 'pass',
      detail: r.trustSource === 'internal' ? `Chains to the internal CA “${rootName}” (configured in settings).` : `Chains to the trusted root “${rootName}”.`,
    });
  } else if (r.aia) {
    // The scanner followed the AIA "CA Issuers" URL from the top of the chain the server sent.
    const missing = r.aia.fetched[0];
    const missingName = missing ? (missing.commonName ?? missing.subject) : (root.issuerCommonName ?? root.issuer);
    add({
      id: 'trust',
      group: 'certificate',
      label: 'Chain of trust',
      status: 'fail',
      cap: r.aia.completes ? 'B' : 'F',
      issue: 'Intermediate missing',
      detail: r.aia.completes
        ? `The server does not send the intermediate certificate “${missingName}”. Opsvorn downloaded it from the AIA URL ${r.aia.url} and the chain then reaches the trusted root “${r.aia.root}”, so browsers cope, but curl, mobile apps and API clients fail. Serve the full chain.`
        : `The server does not send the intermediate certificate (issuer “${missingName}”), and the AIA URL does not repair the chain: ${r.aia.error ?? 'no trusted root was reached'}. For a private PKI, add its root as an internal CA in settings.`,
    });
  } else if (r.trustError === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' && !leaf.selfSigned) {
    add({
      id: 'trust',
      group: 'certificate',
      label: 'Chain of trust',
      status: 'fail',
      cap: aia ? 'B' : 'F',
      issue: 'Intermediate missing',
      detail: aia
        ? `The server does not send the intermediate certificate (issuer “${leaf.issuerCommonName ?? leaf.issuer}”). Browsers may repair this via AIA, but curl, mobile apps and API clients fail. Serve the full chain.`
        : `The server does not send the intermediate certificate (issuer “${leaf.issuerCommonName ?? leaf.issuer}”) and the certificate has no AIA URL, so no client can build the chain.`,
    });
  } else if (r.trustError === 'CERT_HAS_EXPIRED' && now > leaf.notAfter) {
    add({ id: 'trust', group: 'certificate', label: 'Chain of trust', status: 'fail', detail: 'Validation fails because the certificate has expired.' });
  } else {
    const what = describeTrustError(r.trustError);
    const hint = leaf.selfSigned
      ? ' If this is intentional (internal service), add the certificate as an internal CA in Certificates → Settings.'
      : r.trustError === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' || r.trustError === 'SELF_SIGNED_CERT_IN_CHAIN'
        ? ` The chain ends at “${root.commonName ?? root.subject}”. For a private PKI, add its root as an internal CA in settings.`
        : '';
    add({ id: 'trust', group: 'certificate', label: 'Chain of trust', status: 'fail', cap: 'F', issue: what, detail: `${what}.${hint}` });
  }

  const name = r.servername ?? leaf.commonName ?? '';
  if (r.hostnameMatch) {
    add({ id: 'hostname', group: 'certificate', label: 'Hostname', status: 'pass', detail: `Covers ${name || 'the endpoint'}${leaf.sans.length > 1 ? ` (${plural(leaf.sans.length, 'name')} on the certificate)` : ''}.` });
  } else {
    const names = leaf.sans.length ? leaf.sans.slice(0, 5).join(', ') + (leaf.sans.length > 5 ? '…' : '') : (leaf.commonName ?? 'no names');
    add({ id: 'hostname', group: 'certificate', label: 'Hostname', status: 'fail', cap: 'F', issue: 'Hostname mismatch', detail: `Does not cover ${name || 'the endpoint'}; it is issued for ${names}.` });
  }

  const crl = r.crl;
  if (r.ocsp.status === 'revoked') {
    add({
      id: 'revocation',
      group: 'certificate',
      label: 'Revocation',
      status: 'fail',
      cap: 'F',
      issue: 'Revoked',
      detail: `Revoked${r.ocsp.revokedAt ? ` on ${day(r.ocsp.revokedAt)}` : ''}${r.ocsp.revocationReason ? ` (${r.ocsp.revocationReason})` : ''} according to ${r.ocsp.stapled ? 'the stapled OCSP response' : 'the OCSP responder'}.`,
    });
  } else if (crl?.status === 'revoked') {
    add({
      id: 'revocation',
      group: 'certificate',
      label: 'Revocation',
      status: 'fail',
      cap: 'F',
      issue: 'Revoked',
      detail: `Revoked${crl.revokedAt ? ` on ${day(crl.revokedAt)}` : ''}${crl.revocationReason ? ` (${crl.revocationReason})` : ''} according to the CA's certificate revocation list.`,
    });
  } else if (r.ocsp.status === 'good') {
    add({ id: 'revocation', group: 'certificate', label: 'Revocation', status: 'pass', detail: `Not revoked (${r.ocsp.stapled ? 'stapled OCSP response' : 'OCSP responder'}).` });
  } else if (crl?.status === 'good') {
    add({ id: 'revocation', group: 'certificate', label: 'Revocation', status: 'pass', detail: `Not revoked (certificate revocation list${crl.error ? `; ${crl.error}` : ''}).` });
  } else {
    const errors = [r.ocsp.error, crl?.error].filter(Boolean);
    add({
      id: 'revocation',
      group: 'certificate',
      label: 'Revocation',
      status: 'info',
      detail:
        !leaf.ocspUrls.length && !leaf.crlUrls?.length
          ? 'The certificate has no OCSP responder or CRL; revocation was not checked.'
          : errors.length
            ? `Revocation status could not be determined: ${errors.join('; ')}.`
            : 'Revocation status was not checked.',
    });
  }

  const keyLabel = leaf.keyType === 'EC' ? `EC ${leaf.keyCurve ?? `${leaf.keyBits ?? '?'} bits`}` : leaf.keyBits ? `${leaf.keyType} ${leaf.keyBits} bits` : leaf.keyType;
  if (leaf.keyType === 'RSA' && (leaf.keyBits ?? 0) < 1024) {
    add({ id: 'key', group: 'certificate', label: 'Key', status: 'fail', cap: 'F', issue: 'Insecure key', detail: `${keyLabel} can be factored; use RSA 2048+ or EC P-256.` });
  } else if ((leaf.keyType === 'RSA' || leaf.keyType === 'DSA') && (leaf.keyBits ?? 0) < 2048) {
    add({ id: 'key', group: 'certificate', label: 'Key', status: 'fail', cap: 'C', issue: 'Weak key', detail: `${keyLabel} is below the 2048-bit minimum; use RSA 2048+ or EC P-256.` });
  } else if (leaf.keyType === 'EC' && (leaf.keyBits ?? 256) < 256) {
    add({ id: 'key', group: 'certificate', label: 'Key', status: 'fail', cap: 'C', issue: 'Weak key', detail: `${keyLabel} is below 256 bits.` });
  } else {
    add({ id: 'key', group: 'certificate', label: 'Key', status: 'pass', detail: `${keyLabel}.` });
  }

  const signed = r.chain.filter((c) => !c.selfSigned);
  const md5 = signed.find((c) => c.signatureHash === 'md5');
  const sha1 = signed.find((c) => c.signatureHash === 'sha1');
  if (md5) {
    add({ id: 'signature', group: 'certificate', label: 'Signature', status: 'fail', cap: 'F', issue: 'MD5 signature', detail: `“${md5.commonName ?? md5.subject}” is signed with MD5, which is broken.` });
  } else if (sha1) {
    add({ id: 'signature', group: 'certificate', label: 'Signature', status: 'fail', cap: 'C', issue: 'SHA-1 signature', detail: `“${sha1.commonName ?? sha1.subject}” is signed with SHA-1 (${sha1.signatureAlgorithm}); browsers reject SHA-1 certificates.` });
  } else {
    add({ id: 'signature', group: 'certificate', label: 'Signature', status: 'pass', detail: `${leaf.signatureAlgorithm}.` });
  }

  const lifetime = Math.round((leaf.notAfter - leaf.notBefore) / DAY_MS);
  if (r.trustSource === 'public' && lifetime > 398 && leaf.notBefore >= Date.UTC(2020, 8, 1)) {
    add({ id: 'lifetime', group: 'certificate', label: 'Lifetime', status: 'warn', impact: 5, issue: 'Lifetime over 398 days', detail: `Issued for ${plural(lifetime, 'day')}; publicly trusted certificates are limited to 398 days and browsers may reject it.` });
  } else {
    add({ id: 'lifetime', group: 'certificate', label: 'Lifetime', status: 'info', detail: `Issued for ${plural(lifetime, 'day')}.` });
  }

  // ---------------------------------------------------------------- protocol
  const legacy = (['TLSv1', 'TLSv1.1'] as TlsVersion[]).filter((v) => r.protocols[v] === true);
  if (legacy.length) {
    add({ id: 'protocols', group: 'protocol', label: 'Protocol versions', status: 'fail', cap: 'B', issue: `${legacy.map((v) => TLS_VERSION_LABELS[v]).join('/')} enabled`, detail: `Accepts ${legacy.map((v) => TLS_VERSION_LABELS[v]).join(' and ')}, deprecated since 2021 (RFC 8996). Disable them.` });
  } else {
    const on = (Object.keys(r.protocols) as TlsVersion[]).filter((v) => r.protocols[v]);
    add({ id: 'protocols', group: 'protocol', label: 'Protocol versions', status: 'pass', detail: on.length ? `Accepts ${on.map((v) => TLS_VERSION_LABELS[v]).join(', ')} only.` : 'No legacy protocol versions.' });
  }
  if (r.protocols['TLSv1.3'] === true) add({ id: 'tls13', group: 'protocol', label: 'TLS 1.3', status: 'pass', detail: 'Supported.' });
  else if (r.protocols['TLSv1.3'] === false) add({ id: 'tls13', group: 'protocol', label: 'TLS 1.3', status: 'warn', impact: 5, issue: 'No TLS 1.3', detail: 'TLS 1.3 is not supported: handshakes are slower and older cipher suites remain in use.' });
  else add({ id: 'tls13', group: 'protocol', label: 'TLS 1.3', status: 'info', detail: 'Support could not be determined.' });

  if (r.ciphers.anonymous === true) {
    add({ id: 'anonymous', group: 'protocol', label: 'Anonymous suites', status: 'fail', cap: 'F', issue: 'Anonymous ciphers', detail: 'Accepts anonymous or NULL-encryption cipher suites: traffic can be intercepted or read.' });
  }
  if (r.ciphers.forwardSecrecy === false) {
    add({ id: 'forward_secrecy', group: 'protocol', label: 'Forward secrecy', status: 'fail', cap: 'B', issue: 'No forward secrecy', detail: 'No ECDHE/DHE suites: recorded traffic can be decrypted if the key leaks.' });
  } else if (r.ciphers.rsaKeyExchange === true) {
    add({ id: 'forward_secrecy', group: 'protocol', label: 'Forward secrecy', status: 'warn', impact: 5, issue: 'RSA key exchange', detail: 'Forward secrecy is available, but static RSA key exchange is still accepted for some clients.' });
  } else if (r.ciphers.forwardSecrecy === true) {
    add({ id: 'forward_secrecy', group: 'protocol', label: 'Forward secrecy', status: 'pass', detail: 'All accepted suites use ephemeral key exchange.' });
  }
  if (r.ciphers.cbc === true) {
    add({ id: 'cbc', group: 'protocol', label: 'Cipher modes', status: 'warn', impact: 3, issue: 'CBC suites', detail: 'Accepts CBC-mode suites (Lucky13-class weaknesses); prefer AEAD suites only (AES-GCM, ChaCha20-Poly1305).' });
  } else if (r.ciphers.cbc === false) {
    add({ id: 'cbc', group: 'protocol', label: 'Cipher modes', status: 'pass', detail: 'AEAD suites only.' });
  }
  if (r.cipher) add({ id: 'negotiated', group: 'protocol', label: 'Negotiated', status: 'info', detail: `${r.protocol ?? ''} ${r.cipher}${r.keyExchange ? ` with ${r.keyExchange}` : ''}${r.alpn ? `, ALPN ${r.alpn}` : ''}.`.trim() });

  const chainIssues = r.chainIssues.filter((i) => i !== 'incomplete' && i !== 'self_signed');
  if (r.sentChain === null && !chainIssues.length) {
    add({ id: 'chain', group: 'protocol', label: 'Chain delivery', status: 'info', detail: 'The order the server sends its chain could not be observed (TLS 1.2 is disabled).' });
  } else if (!chainIssues.length) {
    add({ id: 'chain', group: 'protocol', label: 'Chain delivery', status: 'pass', detail: `Sends ${plural(r.sentChain?.length ?? r.chain.length, 'certificate')} in order.` });
  } else {
    const impact = (chainIssues.includes('misordered') ? 3 : 0) + (chainIssues.includes('extraneous') ? 2 : 0) + (chainIssues.includes('root_sent') ? 1 : 0);
    const parts = [
      chainIssues.includes('misordered') ? 'certificates are out of order' : null,
      chainIssues.includes('extraneous') ? 'it includes certificates that are not part of the path' : null,
      chainIssues.includes('root_sent') ? 'it includes the root (clients already have it; this only adds bytes)' : null,
    ].filter(Boolean);
    add({
      id: 'chain',
      group: 'protocol',
      label: 'Chain delivery',
      status: chainIssues.some((i) => i !== 'root_sent') ? 'warn' : 'info',
      impact,
      issue: chainIssues.includes('misordered') ? 'Chain out of order' : chainIssues.includes('extraneous') ? 'Extra chain certificates' : null,
      detail: `The server sends ${plural(r.sentChain?.length ?? 0, 'certificate')}: ${parts.join('; ')}.`,
    });
  }

  if (r.ocsp.stapled) add({ id: 'stapling', group: 'protocol', label: 'OCSP stapling', status: 'pass', detail: 'The server staples a fresh OCSP response.' });
  else if (leaf.ocspUrls.length) add({ id: 'stapling', group: 'protocol', label: 'OCSP stapling', status: 'warn', impact: 3, issue: 'No OCSP stapling', detail: 'Not enabled: clients must ask the CA themselves, which is slower and leaks browsing.' });

  // ---------------------------------------------------------------- http
  if (kind === 'https' && r.hsts) {
    const h = r.hsts;
    if (h.error && !h.header) {
      add({ id: 'hsts', group: 'http', label: 'HSTS', status: 'info', detail: `The HTTP request failed (${h.error}); HSTS was not checked.` });
    } else if (!h.header || h.maxAge === null) {
      add({ id: 'hsts', group: 'http', label: 'HSTS', status: 'warn', impact: 5, issue: 'No HSTS', detail: 'No Strict-Transport-Security header: first visits can be downgraded to HTTP.' });
    } else if (h.maxAge < 180 * 86_400) {
      add({ id: 'hsts', group: 'http', label: 'HSTS', status: 'warn', impact: 2, issue: 'Short HSTS', detail: `max-age is ${duration(h.maxAge)}; use at least 180 days (a year to preload).` });
    } else {
      const flags = [h.includeSubDomains ? 'includeSubDomains' : null, h.preload ? 'preload' : null].filter(Boolean).join(', ');
      add({
        id: 'hsts',
        group: 'http',
        label: 'HSTS',
        status: 'pass',
        detail: `max-age ${plural(Math.floor(h.maxAge / 86_400), 'day')}${flags ? `; ${flags}` : ''}.${h.preloadReady ? ' Eligible for the browser preload list.' : ''}`,
      });
    }
  }

  const score = Math.max(0, 100 - items.reduce((s, i) => s + i.impact, 0));
  let grade: CertGrade = gradeFromScore(score);
  for (const i of items) if (i.cap) grade = minGrade(grade, i.cap);
  const capped = items.some((i) => i.cap);
  const failing = items.some((i) => i.status === 'fail');
  const hstsLong = kind !== 'https' || (r.hsts?.maxAge ?? 0) >= 180 * 86_400;
  if (grade === 'A' && !capped && !failing && r.protocols['TLSv1.3'] === true && hstsLong) grade = 'A+';
  return { grade, score, items };
}

/** Problems worth listing on the inventory: failures first, then the largest deductions. */
export function topIssues(items: GradeItem[], max = 4): string[] {
  const weight = (i: GradeItem) => (i.cap ? 100 + (5 - GRADE_RANK[i.cap]) * 10 : 0) + (i.status === 'fail' ? 50 : 0) + i.impact;
  return items
    .filter((i) => i.issue && (i.status === 'fail' || i.status === 'warn'))
    .sort((a, b) => weight(b) - weight(a))
    .slice(0, max)
    .map((i) => i.issue!);
}

/**
 * Reason clients will reject the certificate, for paging. Expiry is excluded: the expiry alert
 * already covers it.
 */
export function trustFailure(r: CertScanResult, now = Date.now()): string | null {
  if (!r.ok || !r.chain[0]) return null;
  const leaf = r.chain[0];
  if (r.ocsp.status === 'revoked' || r.crl?.status === 'revoked') return 'Certificate revoked';
  if (!r.hostnameMatch) return 'Hostname mismatch';
  if (!r.trusted) {
    if (r.trustError === 'CERT_HAS_EXPIRED' && now > leaf.notAfter) return null;
    return describeTrustError(r.trustError);
  }
  return null;
}

/** Overall endpoint health from the latest scan. */
export function endpointStatus(r: CertScanResult | null, now = Date.now()): CertStatus {
  if (!r) return 'pending';
  if (!r.ok) return 'error';
  const leaf = r.chain[0]!;
  const left = (leaf.notAfter - now) / DAY_MS;
  if (r.grade === 'F' || left <= 7 || r.gradeItems.some((i) => i.status === 'fail' && i.cap === 'F')) return 'critical';
  if (left <= 30 || (r.grade && GRADE_RANK[r.grade] <= GRADE_RANK.C) || r.gradeItems.some((i) => i.status === 'fail')) return 'warning';
  return 'ok';
}
