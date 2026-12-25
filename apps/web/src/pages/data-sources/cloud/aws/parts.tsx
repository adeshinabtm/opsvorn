import { AWS_NAMESPACES, AWS_REGIONS, awsRegionName } from '@shared/aws';
import type { CloudAccountCheck, CloudAccountStatus } from '@shared/cloud';
import { clsx } from 'clsx';
import { CircleCheck, CirclePause, CircleX, Clock, Info, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import type { MultiOption } from '../../../../components/form';
import { Badge } from '../../../../components/ui';
import { StepNumber } from '../../parts';

export const AWS_BASE = '/data-sources/cloud/aws';

/** A numbered step of the setup guide, joined to the next one by a line. */
export function Step({
  n,
  title,
  description,
  done,
  last,
  aside,
  children,
}: {
  n: number;
  title: ReactNode;
  description?: ReactNode;
  done?: boolean;
  last?: boolean;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex gap-3.5">
      <div className="flex flex-col items-center">
        <StepNumber n={n} done={done} />
        {!last && <div className="mt-1.5 w-px flex-1 bg-zinc-800" />}
      </div>
      <div className={clsx('min-w-0 flex-1', !last && 'pb-8')}>
        <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {aside}
        </div>
        {description && <p className="mt-1 max-w-3xl text-xs leading-relaxed text-zinc-500">{description}</p>}
        <div className="mt-3">{children}</div>
      </div>
    </div>
  );
}

export function Callout({ tone = 'info', children, className }: { tone?: 'info' | 'warn' | 'success' | 'error'; children: ReactNode; className?: string }) {
  const styles = {
    info: 'border-zinc-800 bg-zinc-900/60 text-zinc-400',
    warn: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
    success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200',
    error: 'border-rose-500/30 bg-rose-500/10 text-rose-200',
  };
  const icons = { info: <Info />, warn: <TriangleAlert />, success: <CircleCheck />, error: <TriangleAlert /> };
  return (
    <div className={clsx('flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed', styles[tone], className)}>
      <span className="mt-px shrink-0 [&_svg]:size-3.5">{icons[tone]}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function RegionBadges({ regions, max = 4 }: { regions: string[]; max?: number }) {
  if (!regions.length) return <span className="text-zinc-600">—</span>;
  const shown = regions.slice(0, max);
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map((r) => (
        <Badge key={r} title={awsRegionName(r)} className="font-mono">
          {r}
        </Badge>
      ))}
      {regions.length > max && (
        <Badge title={regions.slice(max).join(', ')} tone="slate">
          +{regions.length - max}
        </Badge>
      )}
    </span>
  );
}

const STATUS: Record<CloudAccountStatus, { label: string; tone: 'emerald' | 'rose' | 'amber' | 'slate'; icon: ReactNode }> = {
  ok: { label: 'Connected', tone: 'emerald', icon: <CircleCheck /> },
  error: { label: 'Error', tone: 'rose', icon: <CircleX /> },
  pending: { label: 'Pending', tone: 'amber', icon: <Clock /> },
  disabled: { label: 'Paused', tone: 'slate', icon: <CirclePause /> },
};

export function AccountStatusBadge({ status }: { status: CloudAccountStatus }) {
  const s = STATUS[status];
  return (
    <Badge tone={s.tone} icon={s.icon}>
      {s.label}
    </Badge>
  );
}

export function formatUsd(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v > 0 && v < 0.01) return '< $0.01';
  return v.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Random external id for a new polling role (what the trust policy requires in sts:ExternalId). */
export function newExternalId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `opsvorn-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** An IAM role ARN that Opsvorn can assume. */
export const ROLE_ARN_RE = /^arn:aws(-cn|-us-gov)?:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;
/** An IAM principal a trust policy can name: an account root, a role or a user. */
export const PRINCIPAL_ARN_RE = /^arn:aws(-cn|-us-gov)?:iam::\d{12}:(root|(role|user)\/[\w+=,.@/-]{1,512})$/;

/** The IAM role behind an STS assumed-role ARN (trust policies cannot name sessions). */
export function iamPrincipal(arn: string): string {
  const m = /^arn:(aws(?:-cn|-us-gov)?):sts::(\d{12}):assumed-role\/([\w+=,.@-]+)\/.+$/.exec(arn.trim());
  return m ? `arn:${m[1]}:iam::${m[2]}:role/${m[3]}` : arn.trim();
}

const REGION_GROUPS: Array<[string, string]> = [
  ['us-gov-', 'AWS GovCloud (US)'],
  ['us-', 'United States'],
  ['ca-', 'Canada'],
  ['mx-', 'Mexico'],
  ['sa-', 'South America'],
  ['eu-', 'Europe'],
  ['il-', 'Middle East'],
  ['me-', 'Middle East'],
  ['af-', 'Africa'],
  ['ap-', 'Asia Pacific'],
  ['cn-', 'China'],
];

export const REGION_OPTIONS: MultiOption[] = AWS_REGIONS.map((r) => ({
  value: r.code,
  label: r.code,
  hint: r.name,
  group: REGION_GROUPS.find(([prefix]) => r.code.startsWith(prefix))?.[1] ?? 'Other',
}));

export const NAMESPACE_OPTIONS: MultiOption[] = AWS_NAMESPACES.map((n) => ({ value: n.namespace, label: n.namespace, hint: n.label }));

/** Adds typed region codes and namespaces that are valid but not in the built-in lists. */
export function withCustomOptions(options: MultiOption[], values: string[]): MultiOption[] {
  const known = new Set(options.map((o) => o.value));
  const extra = values.filter((v) => !known.has(v)).map((v) => ({ value: v, label: v }));
  return extra.length ? [...options, ...extra] : options;
}

/** One permission check of an account test. */
export interface AwsPermissionResult {
  action: string;
  ok: boolean;
  message: string | null;
}

/** Reads the AWS-specific details of a cloud account test. */
export function testPermissions(details: Record<string, unknown> | undefined): AwsPermissionResult[] {
  const list = details?.permissions;
  return Array.isArray(list) ? (list as AwsPermissionResult[]).filter((p) => p && typeof p.action === 'string') : [];
}

/** The outcome of an account test: the message and each permission the role was checked for. */
export function TestResult({ result, className }: { result: CloudAccountCheck; className?: string }) {
  const permissions = testPermissions(result.details);
  return (
    <Callout tone={result.ok ? 'success' : 'error'} className={className}>
      <p className="break-words">{result.message}</p>
      {permissions.length > 0 && (
        <ul className="mt-2 grid gap-1">
          {permissions.map((p) => (
            <li key={p.action} className="flex min-w-0 items-start gap-1.5">
              {p.ok ? <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-400" /> : <CircleX className="mt-0.5 size-3.5 shrink-0 text-rose-400" />}
              <span className="min-w-0">
                <code className="font-mono text-[11px] text-zinc-200">{p.action}</code>
                {p.message && <span className="text-zinc-400"> — {p.message}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Callout>
  );
}
