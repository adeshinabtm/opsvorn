import { count, desc, eq } from 'drizzle-orm';
import { appsecScans, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { artifactScope, reconcileFindings, type DesiredFinding } from './findings';
import { detectIacFormat, IAC_RULES, scanIac, type IacFormat } from './iac';
import { scanSecrets } from './secrets';
import type { AppsecScan, ScanIssue, ScanResult } from './types';

// IaC misconfiguration and secrets scans of uploaded artifacts. Each (service, filename) is an artifact:
// scanning it again fixes the findings that are gone and reopens the ones that came back.

export const MAX_SCAN_BYTES = 10 * 1024 * 1024;

const IAC_DEFAULT_FILENAME: Record<IacFormat, string> = { kubernetes: 'manifests.yaml', 'terraform-plan': 'plan.json', dockerfile: 'Dockerfile' };

export function issueFindings(kind: 'iac' | 'secret', service: string | null, filename: string, issues: ScanIssue[], format: string): DesiredFinding[] {
  const out = new Map<string, DesiredFinding>();
  for (const i of issues) {
    const identity = kind === 'secret' ? (i.fingerprint ?? `${i.line ?? 0}`) : i.resource;
    const key = `${kind}|${service ?? ''}|${filename}|${i.rule}|${identity}`.slice(0, 1000);
    if (out.has(key)) continue;
    out.set(key, {
      kind,
      key,
      service,
      title: kind === 'secret' ? `${i.title} in ${filename}${i.line ? `:${i.line}` : ''}` : `${i.title}: ${i.resource}`,
      severity: i.severity,
      score: null,
      ruleId: i.rule,
      details: {
        filename,
        format,
        resource: i.resource,
        location: i.location,
        message: i.message,
        remediation: i.remediation,
        ...(i.preview ? { preview: i.preview } : {}),
        ...(i.fingerprint ? { fingerprint: i.fingerprint } : {}),
        ...(i.line ? { line: i.line } : {}),
      },
    });
  }
  return [...out.values()];
}

export interface ScanInput {
  kind: 'iac' | 'secrets';
  service: string | null;
  filename: string | null;
  content: string;
  format?: IacFormat | null;
  source: string;
  userId: string | null;
}

function cleanFilename(name: string | null | undefined): string | null {
  const v = (name ?? '').replace(/[\u0000-\u001f]/g, '').trim();
  return v ? v.slice(0, 300) : null;
}

/** Scans an artifact and reconciles its findings. Throws 400 for unrecognized or unparseable input. */
export async function runScan(ctx: Ctx, input: ScanInput): Promise<ScanResult> {
  if (!input.content.trim()) throw badRequest('the artifact is empty');
  if (Buffer.byteLength(input.content) > MAX_SCAN_BYTES) throw badRequest('the artifact is larger than 10 MB');
  const service = input.service?.trim() || null;
  let filename = cleanFilename(input.filename);
  let format: string;
  let issues: ScanIssue[];
  if (input.kind === 'iac') {
    const fmt = input.format ?? detectIacFormat(input.content, filename);
    if (!fmt) throw badRequest('Unrecognized IaC artifact. Upload a Terraform plan (terraform show -json plan.out), Kubernetes manifests (YAML or JSON) or a Dockerfile.');
    filename ??= IAC_DEFAULT_FILENAME[fmt];
    format = fmt;
    try {
      issues = scanIac(input.content, fmt, filename);
    } catch (err) {
      throw badRequest((err as Error).message);
    }
  } else {
    filename ??= 'snippet.txt';
    format = 'text';
    issues = scanSecrets(input.content, filename);
  }
  const findingKind = input.kind === 'iac' ? 'iac' : 'secret';
  const result = await ctx.mutex.run(`appsec-artifact:${service ?? ''}:${filename}`, async () => {
    const [scan] = await ctx.db
      .insert(appsecScans)
      .values({ kind: input.kind, service, filename, format, findings: issues.length, rules: [...new Set(issues.map((i) => i.rule))], source: input.source, createdBy: input.userId })
      .returning();
    const findings = await reconcileFindings(ctx, artifactScope(findingKind, service, filename!), issueFindings(findingKind, service, filename!, issues, format));
    return { scan: scan!, findings };
  });
  let createdBy: string | null = null;
  if (input.userId) {
    const [u] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, input.userId));
    createdBy = u?.name ?? null;
  }
  return {
    scan: toScan(result.scan, createdBy),
    issues,
    findings: { opened: result.findings.opened, reopened: result.findings.reopened, fixed: result.findings.fixed },
  };
}

function toScan(s: typeof appsecScans.$inferSelect, createdBy: string | null): AppsecScan {
  return {
    id: s.id,
    kind: s.kind === 'iac' ? 'iac' : 'secrets',
    service: s.service,
    filename: s.filename,
    format: s.format,
    findings: s.findings,
    rules: s.rules,
    source: s.source,
    createdBy,
    createdAt: s.createdAt.toISOString(),
  };
}

export async function listScans(ctx: Ctx, opts: { kind?: 'iac' | 'secrets'; limit: number; offset: number }): Promise<{ scans: AppsecScan[]; total: number }> {
  const where = opts.kind ? eq(appsecScans.kind, opts.kind) : undefined;
  const list = await ctx.db
    .select({ s: appsecScans, name: users.name })
    .from(appsecScans)
    .leftJoin(users, eq(users.id, appsecScans.createdBy))
    .where(where)
    .orderBy(desc(appsecScans.createdAt), desc(appsecScans.id))
    .limit(opts.limit)
    .offset(opts.offset);
  const [total] = await ctx.db.select({ n: count() }).from(appsecScans).where(where);
  return { scans: list.map((r) => toScan(r.s, r.name)), total: Number(total?.n ?? 0) };
}

export const iacRuleList = () => Object.values(IAC_RULES);
