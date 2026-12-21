// SNS message signing for tests and the dev script: a self-signed certificate (DER built by hand)
// and the signatures SNS puts on its HTTP(S) deliveries (SignatureVersion 1 = SHA1withRSA,
// 2 = SHA256withRSA over the canonical string below).
// Not imported by the server; nothing here needs vitest.
import { type KeyObject, sign } from 'node:crypto';

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}
const seq = (...p: Buffer[]) => der(0x30, ...p);
const SHA256_RSA = seq(der(0x06, Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])), Buffer.from([0x05, 0x00]));
const utcTime = (d: Date) => der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));
const commonName = (cn: string) => seq(der(0x31, seq(der(0x06, Buffer.from([0x55, 0x04, 0x03])), der(0x0c, Buffer.from(cn)))));

/** A self-signed RSA certificate for sns.amazonaws.com valid between the given dates, as PEM. */
export function selfSignedCertificate(key: KeyObject, publicKey: KeyObject, notBefore: Date, notAfter: Date): string {
  const name = commonName('sns.amazonaws.com');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([0x01, 0x5e])), SHA256_RSA, name, seq(utcTime(notBefore), utcTime(notAfter)), name, spki);
  const cert = seq(tbs, SHA256_RSA, der(0x03, Buffer.concat([Buffer.from([0]), sign('sha256', tbs, key)])));
  return `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
}

/** An SNS HTTP(S) delivery: the JSON document SNS posts. */
export type SnsMessage = Record<string, string>;

/** The canonical string SNS signs: "Key\nValue\n" for these keys, in this order, when present. */
export function snsStringToSign(m: SnsMessage): string {
  const keys = m.Type === 'Notification' ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  return keys
    .filter((k) => m[k] !== undefined)
    .map((k) => `${k}\n${m[k]}\n`)
    .join('');
}

/** The message as SNS sends it: with SignatureVersion, SigningCertURL and Signature. */
export function signSnsMessage(m: SnsMessage, key: KeyObject, certUrl: string, version: '1' | '2' = '1'): SnsMessage {
  const out: SnsMessage = { ...m, SignatureVersion: version, SigningCertURL: certUrl };
  out.Signature = sign(version === '1' ? 'sha1' : 'sha256', Buffer.from(snsStringToSign(out)), key).toString('base64');
  return out;
}
