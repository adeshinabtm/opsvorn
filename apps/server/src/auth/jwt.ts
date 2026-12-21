// JSON Web Token verification for OpenID Connect ID tokens: RS256/384/512, PS256 and ES256/384
// signatures checked with node:crypto against the provider's JWKS, plus the standard claim checks.
import crypto from 'node:crypto';

export interface Jwk {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
}

export interface JwtParts {
  header: { alg?: string; kid?: string; typ?: string };
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
}

export class JwtError extends Error {}

const ALGS: Record<string, { hash: string; kty: 'RSA' | 'EC'; crv?: string; pss?: boolean }> = {
  RS256: { hash: 'sha256', kty: 'RSA' },
  RS384: { hash: 'sha384', kty: 'RSA' },
  RS512: { hash: 'sha512', kty: 'RSA' },
  PS256: { hash: 'sha256', kty: 'RSA', pss: true },
  ES256: { hash: 'sha256', kty: 'EC', crv: 'P-256' },
  ES384: { hash: 'sha384', kty: 'EC', crv: 'P-384' },
};
export const SUPPORTED_JWT_ALGS = Object.keys(ALGS);

function b64json(part: string): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value as Record<string, unknown>;
  } catch {
    throw new JwtError('Malformed token');
  }
}

export function decodeJwt(token: string): JwtParts {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]*$/.test(p))) throw new JwtError('Malformed token');
  return {
    header: b64json(parts[0]!) as JwtParts['header'],
    payload: b64json(parts[1]!),
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: Buffer.from(parts[2]!, 'base64url'),
  };
}

function keyObject(jwk: Jwk): crypto.KeyObject | null {
  try {
    return crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
  } catch {
    return null;
  }
}

/** Keys from `jwks` that could have signed a token with this header. */
export function candidateKeys(header: JwtParts['header'], jwks: Jwk[]): Jwk[] {
  const alg = ALGS[header.alg ?? ''];
  if (!alg) return [];
  return jwks.filter(
    (k) =>
      k.kty === alg.kty &&
      (!k.use || k.use === 'sig') &&
      (!k.alg || k.alg === header.alg) &&
      (!alg.crv || k.crv === alg.crv) &&
      (header.kid === undefined || k.kid === header.kid),
  );
}

/** Verifies the signature with one of the keys; returns the decoded token or throws JwtError. */
export function verifyJwtSignature(token: string, jwks: Jwk[]): JwtParts {
  const jwt = decodeJwt(token);
  const alg = ALGS[jwt.header.alg ?? ''];
  if (!alg) throw new JwtError(`Unsupported signing algorithm "${jwt.header.alg ?? 'none'}"`);
  const keys = candidateKeys(jwt.header, jwks);
  if (!keys.length) throw new JwtError(jwt.header.kid ? `Unknown signing key "${jwt.header.kid}"` : 'No matching signing key');
  for (const jwk of keys) {
    const key = keyObject(jwk);
    if (!key) continue;
    const ok = crypto.verify(
      alg.hash,
      Buffer.from(jwt.signingInput),
      alg.kty === 'EC'
        ? { key, dsaEncoding: 'ieee-p1363' }
        : alg.pss
          ? { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }
          : key,
      jwt.signature,
    );
    if (ok) return jwt;
  }
  throw new JwtError('Invalid token signature');
}

export interface ClaimRules {
  issuer: string;
  audience: string;
  nonce?: string;
  now?: number;
  /** Allowed clock difference in seconds. */
  skewS?: number;
  maxAgeS?: number;
}

/** OpenID Connect Core 3.1.3.7 checks on ID token claims. */
export function validateIdTokenClaims(payload: Record<string, unknown>, rules: ClaimRules): void {
  const now = Math.floor((rules.now ?? Date.now()) / 1000);
  const skew = rules.skewS ?? 60;
  if (payload.iss !== rules.issuer) throw new JwtError(`Unexpected issuer "${String(payload.iss)}"`);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(rules.audience)) throw new JwtError('The token was issued for another client');
  if (aud.length > 1 && payload.azp !== undefined && payload.azp !== rules.audience) throw new JwtError('Unexpected authorized party');
  if (typeof payload.exp !== 'number' || payload.exp + skew < now) throw new JwtError('The token has expired');
  if (typeof payload.iat === 'number' && payload.iat - skew > now) throw new JwtError('The token was issued in the future (check the server clock)');
  if (typeof payload.nbf === 'number' && payload.nbf - skew > now) throw new JwtError('The token is not valid yet');
  if (rules.maxAgeS && typeof payload.iat === 'number' && now - payload.iat > rules.maxAgeS + skew) throw new JwtError('The token is too old');
  if (rules.nonce !== undefined && payload.nonce !== rules.nonce) throw new JwtError('Nonce mismatch');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new JwtError('The token has no subject');
}
