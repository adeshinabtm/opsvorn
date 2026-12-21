// SCRAM (RFC 5802 / 7677) client used by MongoDB and Kafka SASL.
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { CheckError } from './util';

export type ScramHash = 'sha1' | 'sha256' | 'sha512';

const saslName = (s: string) => s.replace(/=/g, '=3D').replace(/,/g, '=2C');

export function parseScram(msg: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of msg.split(',')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

export class ScramClient {
  private readonly nonce: string;
  private readonly bare: string;
  private serverSignature: Buffer | null = null;

  constructor(
    private readonly hash: ScramHash,
    username: string,
    private readonly password: string,
    nonce = randomBytes(18).toString('base64'),
  ) {
    this.nonce = nonce;
    this.bare = `n=${saslName(username)},r=${nonce}`;
  }

  /** client-first-message */
  first(): string {
    return `n,,${this.bare}`;
  }

  /** client-final-message for the server-first-message. */
  final(serverFirst: string): string {
    const f = parseScram(serverFirst);
    if (f.e) throw new CheckError(`SCRAM error: ${f.e}`);
    const r = f.r ?? '';
    if (!r.startsWith(this.nonce)) throw new CheckError('SCRAM server nonce does not extend the client nonce');
    const iterations = Number(f.i);
    if (!f.s || !Number.isInteger(iterations) || iterations < 1) throw new CheckError('Malformed SCRAM server-first-message');
    const len = this.hash === 'sha1' ? 20 : this.hash === 'sha256' ? 32 : 64;
    const salted = pbkdf2Sync(this.password.normalize('NFKC'), Buffer.from(f.s, 'base64'), iterations, len, this.hash);
    const hmac = (key: Buffer, data: string) => createHmac(this.hash, key).update(data).digest();
    const clientKey = hmac(salted, 'Client Key');
    const storedKey = createHash(this.hash).update(clientKey).digest();
    const withoutProof = `c=biws,r=${r}`;
    const authMessage = `${this.bare},${serverFirst},${withoutProof}`;
    const signature = hmac(storedKey, authMessage);
    const proof = Buffer.from(clientKey.map((b, i) => b ^ signature[i]!));
    this.serverSignature = hmac(hmac(salted, 'Server Key'), authMessage);
    return `${withoutProof},p=${proof.toString('base64')}`;
  }

  /** Verifies the server-final-message; throws when the server cannot prove it knows the password. */
  verify(serverFinal: string): void {
    const f = parseScram(serverFinal);
    if (f.e) throw new CheckError(`SCRAM authentication failed: ${f.e}`);
    const v = Buffer.from(f.v ?? '', 'base64');
    if (!this.serverSignature || v.length !== this.serverSignature.length || !timingSafeEqual(v, this.serverSignature)) throw new CheckError('SCRAM server signature mismatch');
  }
}
