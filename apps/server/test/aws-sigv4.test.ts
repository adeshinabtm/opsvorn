import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalPath, normalizePath, signRequest, uriEncode } from '../src/telemetry/aws/sigv4';

interface Vector {
  context: {
    credentials: { access_key_id: string; secret_access_key: string; token?: string };
    expiration_in_seconds: number;
    normalize: boolean;
    region: string;
    service: string;
    sign_body: boolean;
    timestamp: string;
    omit_session_token?: boolean;
  };
  request: string;
  header: { canonicalRequest: string; stringToSign: string; signature: string };
  query: { canonicalRequest: string; stringToSign: string; signature: string };
}

const suite = JSON.parse(readFileSync(new URL('./fixtures/aws/sigv4-suite.json', import.meta.url), 'utf8')) as Record<string, Vector>;

/** Parses the suite's raw HTTP request (paths may contain spaces; folded header lines continue the previous value). */
function parseRequest(raw: string) {
  const [head, ...rest] = raw.split('\n\n');
  const lines = head!.split('\n');
  const first = lines.shift()!;
  const sp = first.indexOf(' ');
  const target = first.slice(sp + 1).replace(/ HTTP\/1\.1$/, '');
  const q = target.indexOf('?');
  const headers: Array<[string, string]> = [];
  for (const line of lines) {
    if (!line) continue;
    if (/^\s/.test(line) && headers.length) headers[headers.length - 1]![1] += `\n${line}`;
    else {
      const c = line.indexOf(':');
      headers.push([line.slice(0, c), line.slice(c + 1)]);
    }
  }
  return {
    method: first.slice(0, sp),
    path: q < 0 ? target : target.slice(0, q),
    query: q < 0 ? '' : target.slice(q + 1),
    headers,
    body: rest.join('\n\n'),
  };
}

describe('SigV4 signer (aws-c-auth signing test suite)', () => {
  const names = Object.keys(suite);

  it('has the full v4 suite', () => {
    expect(names.length).toBeGreaterThanOrEqual(38);
  });

  for (const name of names) {
    for (const mode of ['header', 'query'] as const) {
      it(`${name} (${mode})`, () => {
        const v = suite[name]!;
        const c = v.context;
        const req = parseRequest(v.request);
        const signed = signRequest(req, {
          region: c.region,
          service: c.service,
          credentials: { accessKeyId: c.credentials.access_key_id, secretAccessKey: c.credentials.secret_access_key, sessionToken: c.credentials.token },
          date: new Date(c.timestamp),
          mode,
          expiresIn: c.expiration_in_seconds,
          normalizePath: c.normalize,
          signBody: c.sign_body,
          omitSessionToken: c.omit_session_token,
        });
        const want = v[mode];
        expect(signed.canonicalRequest).toBe(want.canonicalRequest);
        expect(signed.stringToSign).toBe(want.stringToSign);
        expect(signed.signature).toBe(want.signature);
        if (mode === 'header') {
          expect(signed.authorization).toContain(`Signature=${want.signature}`);
          if (c.credentials.token) expect(signed.headers.some(([k, val]) => k.toLowerCase() === 'x-amz-security-token' && val === c.credentials.token)).toBe(true);
        } else {
          expect(signed.query).toMatch(new RegExp(`&X-Amz-Signature=${want.signature}$`));
          if (c.credentials.token) expect(signed.query).toContain(`X-Amz-Security-Token=${uriEncode(c.credentials.token)}`);
        }
      });
    }
  }

  it('signs UNSIGNED-PAYLOAD and sends x-amz-content-sha256 when asked', () => {
    const signed = signRequest(
      { method: 'PUT', path: '/bucket/key', headers: [['Host', 's3.amazonaws.com']], body: 'data' },
      { region: 'us-east-1', service: 's3', credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret' }, date: new Date('2024-01-01T00:00:00Z'), signBody: true, payloadHash: 'UNSIGNED-PAYLOAD', normalizePath: false },
    );
    expect(signed.canonicalRequest.endsWith('\nUNSIGNED-PAYLOAD')).toBe(true);
    expect(signed.canonicalRequest).toContain('x-amz-content-sha256:UNSIGNED-PAYLOAD\n');
    expect(signed.authorization).toContain('SignedHeaders=host;x-amz-content-sha256;x-amz-date,');
  });

  it('normalizes and encodes paths', () => {
    expect(normalizePath('/a/b/../c/./d//')).toBe('/a/c/d/');
    expect(normalizePath('/a/b/..')).toBe('/a/');
    expect(canonicalPath('/caf\u00e9 menu/x', true)).toBe('/caf%C3%A9%20menu/x');
    expect(uriEncode("a+b=c/d!*'()~")).toBe('a%2Bb%3Dc%2Fd%21%2A%27%28%29~');
  });
});
