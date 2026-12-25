// Pure building blocks of the platform area: TOTP, QR, JWT, IP ranges, sealing, SCIM filters and
// patches, the permission map and audit stream formats.
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cidrContains, formatCidr, ipAllowed, parseCidr, parseIp } from '../src/auth/ip';
import { decodeJwt, JwtError, validateIdTokenClaims, verifyJwtSignature, type Jwk } from '../src/auth/jwt';
import { encodeQr, formatBits, qrSvg, rsEncode, versionBits } from '../src/auth/qr';
import { isSealed, seal, unseal } from '../src/auth/seal';
import {
  base32Decode,
  base32Encode,
  consumeRecoveryCode,
  hashRecoveryCode,
  hotp,
  newRecoveryCodes,
  otpauthUri,
  totp,
  totpStep,
  verifyTotp,
} from '../src/auth/totp';
import { auditCsv, auditEvent, signWebhook, streamMatches, syslogLine, type AuditRow } from '../src/platform/audit';
import { applyMappings, profileFromClaims, DEFAULT_OIDC_CONFIG, type OidcConfig } from '../src/platform/oidc';
import { applyPatch, matchesFilter, parseFilter, parsePatchPath, project, ScimError, simpleEquality, toBool } from '../src/platform/scim-filter';
import { emailDomainAllowed, findApiArea, permissionForRequest, rankForPermissions, roleForRequest, rolePermissions, slugifyHandle } from '../src/shared/platform';

const RFC_KEY = Buffer.from('12345678901234567890');

describe('TOTP (RFC 4226 / RFC 6238)', () => {
  it('matches the HOTP test vectors', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((code, counter) => expect(hotp(RFC_KEY, counter)).toBe(code));
  });

  it('matches the SHA-1 TOTP test vectors', () => {
    const vectors: Array<[number, string]> = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ];
    for (const [seconds, code] of vectors) expect(totp(RFC_KEY, seconds * 1000, 8)).toBe(code);
  });

  it('accepts the neighbouring steps once and refuses replays', () => {
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    expect(verifyTotp(RFC_KEY, totp(RFC_KEY, now), { now })).toBe(step);
    expect(verifyTotp(RFC_KEY, totp(RFC_KEY, now - 30_000), { now })).toBe(step - 1);
    expect(verifyTotp(RFC_KEY, totp(RFC_KEY, now + 30_000), { now })).toBe(step + 1);
    expect(verifyTotp(RFC_KEY, totp(RFC_KEY, now - 90_000), { now })).toBeNull();
    // A code that was already used (or an older one) is refused.
    expect(verifyTotp(RFC_KEY, totp(RFC_KEY, now), { now, lastStep: step })).toBeNull();
    expect(verifyTotp(RFC_KEY, ` ${totp(RFC_KEY, now).replace(/(\d{3})/, '$1 ')} `, { now })).toBe(step);
    expect(verifyTotp(RFC_KEY, 'abcdef', { now })).toBeNull();
  });

  it('round-trips base32 and builds otpauth URIs', () => {
    const bytes = crypto.randomBytes(20);
    const text = base32Encode(bytes);
    expect(text).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(text)?.equals(bytes)).toBe(true);
    expect(base32Decode(text.toLowerCase().replace(/(.{4})/g, '$1 '))?.equals(bytes)).toBe(true);
    expect(base32Decode('not base32!')).toBeNull();
    const uri = otpauthUri({ secret: text, issuer: 'Opsvorn (Acme)', account: 'ada@acme.dev' });
    const url = new URL(uri);
    expect(url.protocol).toBe('otpauth:');
    expect(url.searchParams.get('secret')).toBe(text);
    expect(url.searchParams.get('issuer')).toBe('Opsvorn (Acme)');
    expect(decodeURIComponent(url.pathname)).toContain('ada@acme.dev');
  });

  it('uses each recovery code once', () => {
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    const hashes = codes.map(hashRecoveryCode);
    const left = consumeRecoveryCode(hashes, codes[3]!.toUpperCase());
    expect(left).toHaveLength(9);
    expect(consumeRecoveryCode(left!, codes[3]!)).toBeNull();
    expect(consumeRecoveryCode(hashes, 'nope-nope')).toBeNull();
  });
});

describe('QR codes', () => {
  it('computes Reed-Solomon error correction (HELLO WORLD, version 1-M)', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(rsEncode(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it('computes format and version information', () => {
    expect(formatBits(0)).toBe(0b101010000010010);
    expect(formatBits(5)).toBe(0b100000011001110);
    expect(versionBits(7)).toBe(0b000111110010010100);
  });

  it('lays out function patterns and the chosen format bits', () => {
    const qr = encodeQr('otpauth://totp/Opsvorn:ada%40acme.dev?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Opsvorn&algorithm=SHA1&digits=6&period=30')!;
    expect(qr.size).toBe(17 + 4 * qr.version);
    const m = qr.modules;
    // Finder pattern corners and the dark module.
    for (const [r, c] of [
      [0, 0],
      [0, qr.size - 1],
      [qr.size - 1, 0],
    ] as const) {
      expect(m[r]![c]).toBe(true);
    }
    expect(m[4 * qr.version + 9]![8]).toBe(true);
    // Timing patterns alternate.
    for (let i = 8; i < qr.size - 8; i++) {
      expect(m[6]![i]).toBe(i % 2 === 0);
      expect(m[i]![6]).toBe(i % 2 === 0);
    }
    // Format information around the top-left finder (bits 14..9 on row 8, column 0..5).
    const bits = formatBits(qr.mask);
    for (let i = 0; i <= 5; i++) expect(m[8]![i]).toBe(((bits >>> (14 - i)) & 1) === 1);
  });

  it('renders an SVG path and refuses text that is too long', () => {
    const svg = qrSvg('otpauth://totp/x?secret=ABC')!;
    expect(svg.size).toBeGreaterThan(21);
    expect(svg.path).toMatch(/^M\d+ \d+h\d+v1h-\d+z/);
    expect(qrSvg('x'.repeat(5000))).toBeNull();
  });
});

function signJwt(header: Record<string, unknown>, payload: Record<string, unknown>, key: crypto.KeyObject, alg: 'RS256' | 'ES256' | 'PS256'): string {
  const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  const sig =
    alg === 'ES256'
      ? crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
      : alg === 'PS256'
        ? crypto.sign('sha256', Buffer.from(input), { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST })
        : crypto.sign('sha256', Buffer.from(input), key);
  return `${input}.${sig.toString('base64url')}`;
}

describe('JWT verification', () => {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwks: Jwk[] = [
    { ...(rsa.publicKey.export({ format: 'jwk' }) as Jwk), kid: 'rsa-1', use: 'sig' },
    { ...(ec.publicKey.export({ format: 'jwk' }) as Jwk), kid: 'ec-1', use: 'sig' },
  ];
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: 'https://idp.example', aud: 'opsvorn', sub: 'user-1', exp: now + 300, iat: now, nonce: 'n-1' };

  it('verifies RS256, PS256 and ES256 signatures', () => {
    for (const [alg, key, kid] of [
      ['RS256', rsa.privateKey, 'rsa-1'],
      ['PS256', rsa.privateKey, 'rsa-1'],
      ['ES256', ec.privateKey, 'ec-1'],
    ] as const) {
      const token = signJwt({ alg, kid, typ: 'JWT' }, claims, key, alg);
      expect(verifyJwtSignature(token, jwks).payload.sub).toBe('user-1');
    }
  });

  it('rejects tampering, unknown keys and unsafe algorithms', () => {
    const token = signJwt({ alg: 'RS256', kid: 'rsa-1' }, claims, rsa.privateKey, 'RS256');
    const [h, , s] = token.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...claims, sub: 'admin' })).toString('base64url')}.${s}`;
    expect(() => verifyJwtSignature(forged, jwks)).toThrow(JwtError);
    expect(() => verifyJwtSignature(signJwt({ alg: 'RS256', kid: 'other' }, claims, rsa.privateKey, 'RS256'), jwks)).toThrow(/Unknown signing key/);
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`;
    expect(() => verifyJwtSignature(none, jwks)).toThrow(/Unsupported/);
    const hmac = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
    expect(() => verifyJwtSignature(`${hmac}.${crypto.createHmac('sha256', 'x').update(hmac).digest('base64url')}`, jwks)).toThrow(/Unsupported/);
    // An EC key cannot verify an RS256 token.
    expect(() => verifyJwtSignature(signJwt({ alg: 'RS256', kid: 'ec-1' }, claims, rsa.privateKey, 'RS256'), jwks)).toThrow(JwtError);
    expect(() => decodeJwt('a.b')).toThrow(/Malformed/);
  });

  it('validates the ID token claims', () => {
    const rules = { issuer: 'https://idp.example', audience: 'opsvorn', nonce: 'n-1' };
    expect(() => validateIdTokenClaims(claims, rules)).not.toThrow();
    expect(() => validateIdTokenClaims({ ...claims, aud: ['other', 'opsvorn'], azp: 'opsvorn' }, rules)).not.toThrow();
    expect(() => validateIdTokenClaims({ ...claims, iss: 'https://evil.example' }, rules)).toThrow(/issuer/);
    expect(() => validateIdTokenClaims({ ...claims, aud: 'other' }, rules)).toThrow(/another client/);
    expect(() => validateIdTokenClaims({ ...claims, exp: now - 600 }, rules)).toThrow(/expired/);
    expect(() => validateIdTokenClaims({ ...claims, nonce: 'replayed' }, rules)).toThrow(/Nonce/);
    expect(() => validateIdTokenClaims({ ...claims, iat: now + 3600 }, rules)).toThrow(/future/);
  });
});

describe('OIDC profiles and group mappings', () => {
  const cfg: OidcConfig = { ...DEFAULT_OIDC_CONFIG, issuer: 'https://idp', clientId: 'c', clientSecret: '' };

  it('reads email, name and groups from the configured claims', () => {
    expect(profileFromClaims(cfg, { sub: 's1', email: 'Ada@Acme.dev', name: 'Ada Lovelace', groups: ['SRE', 'payments'] })).toEqual({
      subject: 's1',
      email: 'ada@acme.dev',
      name: 'Ada Lovelace',
      groups: ['SRE', 'payments'],
    });
    // Entra ID: no email claim, the UPN carries it; groups as a comma list.
    const entra = profileFromClaims({ ...cfg, groupsClaim: 'roles' }, { sub: 's2', upn: 'grace@acme.dev', given_name: 'Grace', family_name: 'Hopper', roles: 'oncall, sre' });
    expect(entra).toMatchObject({ email: 'grace@acme.dev', name: 'Grace Hopper', groups: ['oncall', 'sre'] });
    expect(profileFromClaims(cfg, { sub: 's3', email: 'x@acme.dev' }).groups).toBeNull();
    expect(() => profileFromClaims(cfg, { sub: 's4', email: 'x@acme.dev', email_verified: false })).toThrow(/not verified/);
    expect(() => profileFromClaims(cfg, { email: 'x@acme.dev' })).toThrow(/subject/);
  });

  it('maps groups to teams and the highest role (case-insensitive)', () => {
    const mappings = [
      { group: 'sre', teamId: 't-sre', role: 'responder' as const },
      { group: 'Platform-Admins', role: 'admin' as const },
      { group: 'payments', teamId: 't-pay' },
    ];
    expect(applyMappings(mappings, ['SRE', 'payments'])).toEqual({ teamIds: ['t-sre', 't-pay'], role: 'responder' });
    expect(applyMappings(mappings, ['platform-admins', 'sre']).role).toBe('admin');
    expect(applyMappings(mappings, ['marketing'])).toEqual({ teamIds: [], role: null });
  });
});

describe('IP allowlists', () => {
  it('parses IPv4, IPv6 and IPv4-mapped addresses', () => {
    expect(parseIp('10.1.2.3')).toEqual({ v: 4, addr: 0x0a010203n });
    expect(parseIp('::ffff:10.1.2.3')).toEqual({ v: 4, addr: 0x0a010203n });
    expect(parseIp('2001:db8::1')?.v).toBe(6);
    expect(parseIp('256.1.1.1')).toBeNull();
    expect(parseIp('2001:db8::1::2')).toBeNull();
  });

  it('matches ranges and normalizes them', () => {
    expect(cidrContains(parseCidr('10.0.0.0/8')!, '10.200.3.4')).toBe(true);
    expect(cidrContains(parseCidr('10.0.0.0/8')!, '11.0.0.1')).toBe(false);
    expect(cidrContains(parseCidr('10.0.0.0/8')!, '::ffff:10.9.9.9')).toBe(true);
    expect(cidrContains(parseCidr('2001:db8::/32')!, '2001:db8:abcd::42')).toBe(true);
    expect(cidrContains(parseCidr('2001:db8::/32')!, '10.0.0.1')).toBe(false);
    expect(ipAllowed('127.0.0.1', [])).toBe(true);
    expect(ipAllowed('127.0.0.1', ['10.0.0.0/8', '127.0.0.1'])).toBe(true);
    expect(ipAllowed('192.168.1.1', ['10.0.0.0/8'])).toBe(false);
    expect(formatCidr(' 10.1.2.3/8 ')).toBe('10.0.0.0/8');
    expect(formatCidr('203.0.113.7')).toBe('203.0.113.7');
    expect(formatCidr('2001:0db8:0000:0000:0000:0000:0000:0001/64')).toBe('2001:db8::/64');
    expect(formatCidr('10.0.0.0/33')).toBeNull();
    expect(formatCidr('example.com')).toBeNull();
  });
});

describe('sealed secrets', () => {
  it('round-trips per purpose and refuses another purpose or secret', () => {
    const sealed = seal('instance-secret', 'totp', 'JBSWY3DP');
    expect(isSealed(sealed)).toBe(true);
    expect(sealed).not.toContain('JBSWY3DP');
    expect(unseal('instance-secret', 'totp', sealed)).toBe('JBSWY3DP');
    expect(unseal('instance-secret', 'sso-client-secret', sealed)).toBeNull();
    expect(unseal('other-secret', 'totp', sealed)).toBeNull();
    expect(seal('instance-secret', 'totp', 'JBSWY3DP')).not.toBe(sealed);
  });
});

describe('SCIM filters', () => {
  const ada = {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    id: 'u1',
    userName: 'Ada@Acme.dev',
    externalId: '00u1',
    name: { givenName: 'Ada', familyName: 'Lovelace' },
    emails: [
      { value: 'ada@acme.dev', type: 'work', primary: true },
      { value: 'ada@home.example', type: 'home' },
    ],
    active: true,
    meta: { created: '2026-01-02T00:00:00.000Z' },
  };

  it('parses and evaluates the RFC 7644 filter grammar', () => {
    const t = (f: string) => matchesFilter(parseFilter(f), ada);
    expect(t('userName eq "ada@acme.dev"')).toBe(true);
    expect(t('USERNAME Eq "ADA@ACME.DEV"')).toBe(true);
    expect(t('name.familyName sw "Love" and active eq true')).toBe(true);
    expect(t('emails[type eq "work" and value co "@acme"]')).toBe(true);
    expect(t('emails[type eq "other"]')).toBe(false);
    expect(t('emails.value ew "home.example"')).toBe(true);
    expect(t('not (active eq false) and externalId pr')).toBe(true);
    expect(t('title pr or (userName ne "x" and meta.created gt "2025-12-31T00:00:00Z")')).toBe(true);
    expect(t('meta.created lt "2026-01-01T00:00:00Z"')).toBe(false);
    expect(t('urn:ietf:params:scim:schemas:core:2.0:User:userName eq "ada@acme.dev"')).toBe(true);
  });

  it('rejects malformed filters with invalidFilter', () => {
    for (const bad of ['userName eq', 'userName zz "x"', '(userName eq "x"', 'userName eq "x" and', '"x" eq userName', 'a['.repeat(60)]) {
      try {
        parseFilter(bad);
        throw new Error(`accepted ${bad}`);
      } catch (err) {
        expect(err).toBeInstanceOf(ScimError);
        expect((err as ScimError).scimType).toBe('invalidFilter');
      }
    }
  });

  it('finds equality lookups for the indexed fast path', () => {
    expect(simpleEquality(parseFilter('userName eq "a@b.c"'))).toEqual({ path: 'username', value: 'a@b.c' });
    expect(simpleEquality(parseFilter('userName co "a"'))).toBeNull();
  });
});

describe('SCIM patches', () => {
  const user = () => ({
    userName: 'ada@acme.dev',
    active: true,
    name: { givenName: 'Ada', familyName: 'Lovelace' },
    emails: [{ value: 'ada@acme.dev', type: 'work', primary: true }],
    members: [{ value: 'a' }, { value: 'b' }, { value: 'c' }],
  });

  it('applies Okta-style operations', () => {
    const out = applyPatch(user(), [{ op: 'replace', value: { active: false } }]);
    expect(out.active).toBe(false);
    const named = applyPatch(user(), [{ op: 'replace', path: 'name.familyName', value: 'King' }]);
    expect(named.name).toEqual({ givenName: 'Ada', familyName: 'King' });
  });

  it('applies Entra ID-style operations (capitalized ops, string booleans, filtered paths)', () => {
    const out = applyPatch(user(), [
      { op: 'Replace', path: 'active', value: 'False' },
      { op: 'Replace', path: 'emails[type eq "work"].value', value: 'ada.lovelace@acme.dev' },
      { op: 'Add', path: 'emails[type eq "home"].value', value: 'ada@home.example' },
      { op: 'Add', path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department', value: 'SRE' },
    ]);
    expect(toBool(out.active)).toBe(false);
    expect(out.emails).toEqual([
      { value: 'ada.lovelace@acme.dev', type: 'work', primary: true },
      { type: 'home', value: 'ada@home.example' },
    ]);
    expect((out['urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'] as Record<string, unknown>).department).toBe('SRE');
  });

  it('adds and removes group members', () => {
    const added = applyPatch(user(), [{ op: 'add', path: 'members', value: [{ value: 'd' }, { value: 'a' }] }]);
    expect((added.members as Array<{ value: string }>).map((m) => m.value)).toEqual(['a', 'b', 'c', 'd']);
    const removed = applyPatch(user(), [{ op: 'remove', path: 'members[value eq "b"]' }]);
    expect((removed.members as Array<{ value: string }>).map((m) => m.value)).toEqual(['a', 'c']);
    // Entra ID sends removals as a value list on the attribute.
    const entra = applyPatch(user(), [{ op: 'Remove', path: 'members', value: [{ value: 'a' }, { value: 'c' }] }]);
    expect((entra.members as Array<{ value: string }>).map((m) => m.value)).toEqual(['b']);
    expect(applyPatch(user(), [{ op: 'remove', path: 'members' }]).members).toBeUndefined();
  });

  it('rejects invalid operations', () => {
    expect(() => applyPatch(user(), [{ op: 'move', path: 'active', value: true }])).toThrow(ScimError);
    expect(() => applyPatch(user(), [{ op: 'remove' }])).toThrow(/path/i);
    expect(() => parsePatchPath('emails[type eq "work"')).toThrow(ScimError);
  });

  it('projects attributes', () => {
    const resource = { schemas: ['x'], id: '1', userName: 'a', emails: [], meta: {} };
    expect(Object.keys(project(resource, 'userName'))).toEqual(['schemas', 'id', 'userName']);
    expect(Object.keys(project(resource, undefined, 'emails,meta'))).toEqual(['schemas', 'id', 'userName']);
  });
});

describe('permission map', () => {
  it('builds the built-in roles from the catalog', () => {
    expect(rolePermissions('viewer')).toContain('monitors.read');
    expect(rolePermissions('viewer')).not.toContain('monitors.write');
    expect(rolePermissions('responder')).toContain('alerts.ack');
    expect(rolePermissions('admin')).toContain('audit.read');
    expect(rankForPermissions(rolePermissions('responder'))).toBe('responder');
    expect(rankForPermissions(['monitors.read'])).toBeNull();
  });

  it('maps API paths to permissions, most specific area first', () => {
    expect(findApiArea('/users/123/contact-methods')?.write).toBe('profile.write');
    expect(findApiArea('/users/123')?.write).toBe('users.write');
    expect(permissionForRequest('GET', '/monitors?limit=5').permission).toBe('monitors.read');
    expect(permissionForRequest('DELETE', '/monitors/1').permission).toBe('monitors.write');
    expect(permissionForRequest('POST', '/logs/search').permission).toBe('logs.read');
    expect(permissionForRequest('POST', '/incidents').permission).toBe('incidents.declare');
    expect(permissionForRequest('GET', '/not-mapped').area).toBeNull();
  });

  it('confines restricted principals to their permissions', () => {
    const perms = new Set(['monitors.read', 'monitors.write']);
    expect(roleForRequest(perms, 'POST', '/monitors', { allowUnmapped: false })).toEqual({ role: 'responder' });
    expect(roleForRequest(perms, 'GET', '/alerts', { allowUnmapped: false }).denied).toMatch(/alerts.read/);
    expect(roleForRequest(perms, 'GET', '/not-mapped', { allowUnmapped: false }).denied).toMatch(/cannot use this endpoint/);
    expect(roleForRequest(new Set(rolePermissions('viewer')), 'GET', '/not-mapped', { allowUnmapped: true })).toEqual({ role: 'viewer' });
  });

  it('allows just the read-only query paths without treating writes with the same suffix as reads', () => {
    const perms = new Set(['telemetry.read', 'logs.read']);
    const scoped = (method: string, path: string) => roleForRequest(perms, method, path, { allowUnmapped: false });
    expect(scoped('POST', '/dashboards/widget-data?from=100')).toEqual({ role: 'viewer' });
    expect(scoped('POST', '/logs/histogram/')).toEqual({ role: 'viewer' });
    expect(scoped('POST', '/pipelines/test')).toEqual({ role: 'viewer' });
    expect(scoped('POST', '/explorer/queries/123/run')).toEqual({ role: 'viewer' });
    expect(scoped('POST', '/explorer/reports/123/run').denied).toMatch(/telemetry\.write/);
    expect(scoped('POST', '/pipelines/destinations/test').denied).toMatch(/telemetry\.write/);
    expect(scoped('POST', '/dashboards/import').denied).toMatch(/dashboards\.write/);
    expect(scoped('DELETE', '/dashboards/widget-data').denied).toMatch(/dashboards\.write/);
    expect(scoped('POST', '/paging/simulate').denied).toMatch(/oncall\.read/);
  });

  it('checks email domains and team handles', () => {
    expect(emailDomainAllowed('ada@acme.dev', [])).toBe(true);
    expect(emailDomainAllowed('Ada@ACME.dev', ['acme.dev'])).toBe(true);
    // Subdomains must be listed explicitly.
    expect(emailDomainAllowed('ada@eu.acme.dev', ['acme.dev'])).toBe(false);
    expect(emailDomainAllowed('ada@notacme.dev', ['acme.dev'])).toBe(false);
    expect(slugifyHandle('Payments & Billing (EU)')).toBe('payments-billing-eu');
  });
});

describe('audit stream formats', () => {
  const row: AuditRow = {
    id: 42,
    createdAt: new Date('2026-12-11T10:00:00.000Z'),
    userId: '11111111-1111-4111-8111-111111111111',
    userName: 'Ada, "the" admin',
    userEmail: 'ada@acme.dev',
    action: 'update',
    entityType: 'security_policy',
    entityId: null,
    meta: { changes: { requireMfa: [false, true] } },
    ip: '10.0.0.1',
    userAgent: 'curl/8',
    via: 'session',
  } as AuditRow;

  it('signs webhooks with a timestamped HMAC', () => {
    const header = signWebhook('s3cret', '{"a":1}', 1_700_000_000);
    const mac = crypto.createHmac('sha256', 's3cret').update('1700000000.{"a":1}').digest('hex');
    expect(header).toBe(`t=1700000000,v1=${mac}`);
  });

  it('writes RFC 5424 syslog lines and CSV with escaping', () => {
    const line = syslogLine(auditEvent(row), 'opsvorn.acme.dev');
    expect(line).toMatch(/^<109>1 2026-12-11T10:00:00.000Z opsvorn.acme.dev opsvorn - update - \{/);
    expect(JSON.parse(line.slice(line.indexOf('{'))).actor.email).toBe('ada@acme.dev');
    const csv = auditCsv([row]).split('\n');
    expect(csv[0]).toBe('id,time,actor,actor_email,via,ip,action,entity_type,entity_id,user_agent,meta');
    expect(csv[1]).toContain('"Ada, ""the"" admin"');
  });

  it('filters stream events by action and entity type', () => {
    expect(streamMatches({}, row)).toBe(true);
    expect(streamMatches({ actions: ['update'], entityTypes: ['security_policy'] }, row)).toBe(true);
    expect(streamMatches({ actions: ['login'] }, row)).toBe(false);
    expect(streamMatches({ entityTypes: ['user'] }, row)).toBe(false);
  });
});
