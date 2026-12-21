import { isIP } from 'node:net';
import { z } from 'zod';
import { zEmail, zPassword } from '../api/auth';
import { freePlan, hostedRates, slugError } from '../shared/hosting';

export function hostedOrigin(raw: string | undefined) {
  const url = raw && URL.parse(raw);
  if (!url || url.pathname !== '/' || url.username || url.password || url.search || url.hash ||
      isIP(url.hostname) || url.hostname.length > 204 || !url.hostname.includes('.') ||
      url.hostname.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname.endsWith('.localhost')))) {
    throw new Error('OPSVORN_HOSTED_ORIGIN must be an HTTPS root domain, or an HTTP subdomain of localhost for development.');
  }
  return url.origin;
}

export const slotKey = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/, 'Use a unique random key of at least 32 characters per worker.');
const quantity = z.number().int().min(0).max(1_000_000);
export const registration = z.strictObject({
  orgName: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(100),
  email: zEmail,
  slug: z.string().trim().toLowerCase().superRefine((value, ctx) => {
    const message = slugError(value);
    if (message) ctx.addIssue({ code: 'custom', message });
  }),
  tier: z.enum(['free', 'team']).default('team'),
  cycle: z.enum(['annual', 'monthly']),
  quantities: z.strictObject({
    seats: quantity.min(1), hosts: quantity, logs: quantity, apm: quantity, metrics: quantity, api: quantity, browser: quantity,
  }),
}).refine(
  ({ tier, cycle, quantities }) => tier !== 'free' || (cycle === freePlan.cycle && hostedRates.every(({ id }) => quantities[id] === freePlan.quantities[id])),
  { message: 'Free has a fixed monthly allowance. Choose Team to customize your usage.' },
);
export const ownerPassword = zPassword.min(12, 'Use at least 12 characters for the owner password.');
export type Registration = z.infer<typeof registration>;
