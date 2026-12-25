// Custom domains: a page answers on status.example.com once a DNS TXT record proves ownership.
import { Resolver } from 'node:dns/promises';
import { and, eq, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { statusPages } from '../db/schema';
import type { Ctx } from '../engine/context';
import { randomToken } from '../lib/crypto';
import { errorMessage } from '../lib/util';
import type { DomainStatus } from '../shared/statuspages';
import { baseHost, forgetHosts, normalizeDomain, type PageRow } from './pages';
import { invalidatePublic } from './public';

export const CHALLENGE_PREFIX = '_opsvorn-challenge';
const PENDING_RECHECK_MS = 5 * 60_000;
const FAILED_RECHECK_MS = 60 * 60_000;
const VERIFIED_RECHECK_MS = 6 * 60 * 60_000;
/** A verified domain whose TXT record goes missing keeps answering this long, so a DNS mishap doesn't take the page down. */
export const DOMAIN_GRACE_MS = 72 * 60 * 60_000;

let dnsServers: string[] | null = null;

/** Tests point verification at a local DNS server; null restores the system resolvers. */
export function setStatusDnsServers(servers: string[] | null): void {
  dnsServers = servers;
}

export const newDomainToken = () => randomToken(18);

export interface DomainInstructions {
  domain: string;
  status: DomainStatus;
  /** Point the domain at Opsvorn (or at the proxy in front of it). */
  cname: { name: string; value: string };
  /** Proves ownership. */
  txt: { name: string; value: string };
  checkedAt: string | null;
  verifiedAt: string | null;
  error: string | null;
  /** When the TXT record of a verified domain was first found missing. */
  lostAt: string | null;
  /** When a domain with a missing record stops answering unless the record comes back. */
  revokesAt: string | null;
}

export function domainInstructions(ctx: Ctx, page: PageRow): DomainInstructions | null {
  if (!page.customDomain) return null;
  return {
    domain: page.customDomain,
    status: (page.domainStatus as DomainStatus) || 'pending',
    cname: { name: page.customDomain, value: baseHost(ctx) },
    txt: { name: `${CHALLENGE_PREFIX}.${page.customDomain}`, value: `opsvorn-verify=${page.domainToken ?? ''}` },
    checkedAt: page.domainCheckedAt?.toISOString() ?? null,
    verifiedAt: page.domainVerifiedAt?.toISOString() ?? null,
    error: page.domainError,
    lostAt: page.domainLostAt?.toISOString() ?? null,
    revokesAt: page.domainLostAt ? new Date(page.domainLostAt.getTime() + DOMAIN_GRACE_MS).toISOString() : null,
  };
}

/** Validates a custom domain for a page: a hostname that is not Opsvorn's own. */
export function checkDomainInput(ctx: Ctx, input: string): { domain: string | null; error: string | null } {
  if (!input.trim()) return { domain: null, error: null };
  const domain = normalizeDomain(input);
  if (!domain) return { domain: null, error: 'Enter a hostname such as status.example.com' };
  const own = baseHost(ctx);
  const root = ctx.config.organization ? own.slice(own.indexOf('.')) : null;
  if (domain === own || (root && `.${domain}`.endsWith(root))) return { domain: null, error: "That is Opsvorn's own address" };
  if (domain === 'localhost' || domain.endsWith('.localhost')) return { domain: null, error: 'Local hostnames cannot be verified' };
  return { domain, error: null };
}

async function lookupTxt(name: string): Promise<string[]> {
  const resolver = new Resolver({ timeout: 5000, tries: 2 });
  if (dnsServers) resolver.setServers(dnsServers);
  try {
    return (await resolver.resolveTxt(name)).map((chunks) => chunks.join(''));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') return [];
    throw err;
  }
}

/** Looks up the TXT challenge and stores the result. */
export async function verifyDomain(ctx: Ctx, page: PageRow): Promise<PageRow> {
  if (!page.customDomain) return page;
  const now = new Date();
  const name = `${CHALLENGE_PREFIX}.${page.customDomain}`;
  const expected = `opsvorn-verify=${page.domainToken ?? ''}`;
  let status: DomainStatus;
  let error: string | null = null;
  try {
    const records = await lookupTxt(name);
    if (records.some((r) => r.trim() === expected)) status = 'verified';
    else {
      status = 'failed';
      error = records.some((r) => r.startsWith('opsvorn-verify='))
        ? `The TXT record at ${name} has a different value: expected ${expected}`
        : `No TXT record found at ${name}`;
    }
  } catch (err) {
    status = 'failed';
    error = `DNS lookup failed: ${errorMessage(err)}`;
  }
  let lostAt: Date | null = null;
  if (page.domainStatus === 'verified' && status === 'failed') {
    if (error?.startsWith('DNS lookup failed')) {
      // A domain that was verified once stays verified through a transient DNS failure.
      status = 'verified';
      lostAt = page.domainLostAt;
      error = lostAt ? page.domainError : null;
    } else {
      // The record is gone or changed: keep answering through the grace period, then stop.
      lostAt = page.domainLostAt ?? now;
      if (now.getTime() - lostAt.getTime() < DOMAIN_GRACE_MS) {
        status = 'verified';
        if (!page.domainLostAt) {
          ctx.log.warn(`status page ${page.slug}: the TXT record of ${page.customDomain} is missing; the domain stops answering in 72 hours unless it comes back`);
        }
      } else {
        lostAt = null;
        ctx.log.warn(`status page ${page.slug}: ${page.customDomain} is no longer verified (${error})`);
      }
    }
  }
  const [row] = await ctx.db
    .update(statusPages)
    .set({
      domainStatus: status,
      domainError: status === 'verified' && !lostAt ? null : error,
      domainCheckedAt: now,
      domainVerifiedAt: status === 'verified' ? (page.domainVerifiedAt ?? now) : null,
      domainLostAt: lostAt,
    })
    .where(and(eq(statusPages.id, page.id), eq(statusPages.customDomain, page.customDomain)))
    .returning();
  if (status !== page.domainStatus) {
    forgetHosts(ctx);
    invalidatePublic(ctx, page.id);
  }
  return row ?? page;
}

/** Leader loop: re-checks pending domains every five minutes, failed ones hourly and verified ones every six hours (hourly while the record is missing). */
export async function checkDomains(ctx: Ctx): Promise<number> {
  const now = Date.now();
  const due = await ctx.db
    .select()
    .from(statusPages)
    .where(
      and(
        isNotNull(statusPages.customDomain),
        or(
          and(eq(statusPages.domainStatus, 'pending'), or(isNull(statusPages.domainCheckedAt), lt(statusPages.domainCheckedAt, new Date(now - PENDING_RECHECK_MS)))),
          and(eq(statusPages.domainStatus, 'failed'), or(isNull(statusPages.domainCheckedAt), lt(statusPages.domainCheckedAt, new Date(now - FAILED_RECHECK_MS)))),
          and(eq(statusPages.domainStatus, 'verified'), or(isNull(statusPages.domainCheckedAt), lt(statusPages.domainCheckedAt, new Date(now - VERIFIED_RECHECK_MS)))),
          and(eq(statusPages.domainStatus, 'verified'), isNotNull(statusPages.domainLostAt), lt(statusPages.domainCheckedAt, new Date(now - FAILED_RECHECK_MS))),
        ),
      ),
    )
    .limit(25);
  for (const page of due) await verifyDomain(ctx, page);
  return due.length;
}

/** Fields to store when an admin sets or clears a page's domain. */
export function domainFields(domain: string | null, current: Pick<PageRow, 'customDomain'> | null) {
  if (current && domain === current.customDomain) return {};
  if (!domain) {
    return { customDomain: null, domainToken: null, domainStatus: 'none', domainError: null, domainCheckedAt: null, domainVerifiedAt: null, domainLostAt: null };
  }
  return { customDomain: domain, domainToken: newDomainToken(), domainStatus: 'pending', domainError: null, domainCheckedAt: null, domainVerifiedAt: null, domainLostAt: null };
}
