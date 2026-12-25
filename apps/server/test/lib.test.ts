import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapSeverity } from '../src/api/integrations';
import { loadConfig } from '../src/config';
import { hashPassword, newTraceparent, signToken, twilioSignature, verifyPassword, verifyToken } from '../src/lib/crypto';
import { interpolate } from '../src/lib/template';

const inOneMinute = () => Math.floor(Date.now() / 1000) + 60;

describe('signed tokens', () => {
  it('round-trips the payload', () => {
    const exp = inOneMinute();
    expect(verifyToken(signToken({ alert: 7, exp }, 's3cret'), 's3cret')).toEqual({ alert: 7, exp });
  });

  it('rejects other secrets, tampering, expiry and garbage', () => {
    const exp = inOneMinute();
    const token = signToken({ alert: 7, action: 'ack', exp }, 's3cret');
    expect(verifyToken(token, 'other-secret')).toBeNull();
    const signature = token.split('.')[1];
    const forged = Buffer.from(JSON.stringify({ alert: 8, action: 'ack', exp })).toString('base64url');
    expect(verifyToken(`${forged}.${signature}`, 's3cret')).toBeNull();
    expect(verifyToken(signToken({ exp: Math.floor(Date.now() / 1000) - 1 }, 's3cret'), 's3cret')).toBeNull();
    expect(verifyToken('garbage', 's3cret')).toBeNull();
  });
});

describe('passwords', () => {
  it('hashes with a random salt and verifies', async () => {
    const a = await hashPassword('correct horse');
    const b = await hashPassword('correct horse');
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse', a)).toBe(true);
    expect(await verifyPassword('wrong horse', a)).toBe(false);
    expect(await verifyPassword('x', null)).toBe(false);
    expect(await verifyPassword('x', 'md5$abc')).toBe(false);
  });
});

describe('Twilio request signatures', () => {
  it('matches the example from the Twilio documentation', () => {
    const params = { CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212' };
    expect(twilioSignature('12345', 'https://mycompany.com/myapp.php?foo=1&bar=2', params)).toBe('0/KCTR6DLpKmkAf8muzZqo1nDgQ=');
  });
});

describe('trace context', () => {
  it('creates W3C traceparent headers', () => {
    const { header, traceId } = newTraceparent();
    expect(header).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(header.split('-')[1]).toBe(traceId);
  });
});

describe('templates', () => {
  it('substitutes variables and built-ins and leaves unknown placeholders alone', () => {
    expect(interpolate('Bearer {{ token }} / {{missing}}', { token: 'abc' })).toBe('Bearer abc / {{missing}}');
    expect(interpolate('{{$uuid}}')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(Number(interpolate('{{$timestamp}}'))).toBeGreaterThan(1.7e12);
  });

  it('does not resolve inherited object properties', () => {
    expect(interpolate('{{constructor}} {{__proto__}}', {})).toBe('{{constructor}} {{__proto__}}');
  });
});

describe('integration severity mapping', () => {
  it.each([
    ['P1', 'critical'],
    ['error', 'high'],
    ['WARN', 'warning'],
    ['info', 'info'],
    [undefined, 'critical'],
    ['something-else', 'critical'],
  ])('%s -> %s', (input, expected) => {
    expect(mapSeverity(input)).toBe(expected);
  });
});

describe('environment configuration', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('treats blank values from copied .env files as unset', () => {
    vi.stubEnv('PORT', '');
    vi.stubEnv('OPSVORN_BASE_URL', ' ');
    vi.stubEnv('OPSVORN_MAX_CONCURRENT_CHECKS', '');
    const cfg = loadConfig();
    expect(cfg.port).toBe(3000);
    expect(cfg.baseUrl).toBe('http://localhost:3000');
    expect(cfg.maxConcurrentChecks).toBe(50);
  });

  it('refuses numbers that would stall the engine', () => {
    vi.stubEnv('OPSVORN_MAX_CONCURRENT_CHECKS', '0');
    expect(() => loadConfig()).toThrow(/OPSVORN_MAX_CONCURRENT_CHECKS/);
    vi.stubEnv('OPSVORN_MAX_CONCURRENT_CHECKS', 'ten');
    expect(() => loadConfig()).toThrow(/whole number/);
  });

  it.each([
    ['', true],
    ['false', false],
    ['2', 2],
    [' 10.0.0.0/8 , 127.0.0.1 ', '10.0.0.0/8,127.0.0.1'],
  ])('OPSVORN_TRUST_PROXY=%s -> %s', (raw, expected) => {
    vi.stubEnv('OPSVORN_TRUST_PROXY', raw);
    expect(loadConfig().trustProxy).toBe(expected);
  });
});
