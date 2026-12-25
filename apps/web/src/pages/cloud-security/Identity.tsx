import { clsx } from 'clsx';
import { CircleCheck, CircleX, Crown, KeyRound, ShieldCheck } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { maxSeverity, resourceTypeLabel, type IdentityPrincipal, type IdentityRisksResponse } from '@shared/posture';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useIdentity } from './api';
import { BASE, CspmHeader, FindingsTable, ProviderBadge, RiskMeter, SeverityBadge } from './parts';

type View = 'risky' | 'admins' | 'no-mfa' | 'escalation' | 'all';

const STALE_KEY_DAYS = 90;

const KIND_LABELS: Record<IdentityPrincipal['kind'], string> = {
  user: 'User',
  role: 'Role',
  group: 'Group',
  'service-account': 'Service account',
  member: 'Member',
  principal: 'Principal',
};

export default function Identity() {
  useDocumentTitle('Identity risks · Cloud security');
  const identity = useIdentity();
  return (
    <>
      <CspmHeader section="identity" />
      {identity.isLoading ? (
        <LoadingState />
      ) : identity.error ? (
        <ErrorState error={identity.error} onRetry={() => void identity.refetch()} />
      ) : identity.data ? (
        <IdentityBody data={identity.data} />
      ) : null}
    </>
  );
}

function IdentityBody({ data }: { data: IdentityRisksResponse }) {
  const s = data.summary;
  const tiles: Array<{ label: string; value: number; bad?: boolean; hint: string }> = [
    { label: 'Principals', value: s.principals, hint: 'Users, roles, groups and service accounts in scanned accounts' },
    { label: 'Admins', value: s.admins, bad: s.admins > 0, hint: 'Principals with administrator or owner rights' },
    { label: 'Without MFA', value: s.withoutMfa, bad: s.withoutMfa > 0, hint: 'Console users without multi-factor authentication' },
    { label: 'Stale keys', value: s.staleKeys, bad: s.staleKeys > 0, hint: `Active access keys older than ${STALE_KEY_DAYS} days or unused for that long` },
    { label: 'Escalation paths', value: s.escalationPaths, bad: s.escalationPaths > 0, hint: 'Permissions that let a principal grant itself more access' },
    { label: 'Cross-account trust', value: s.crossAccountTrusts, bad: s.crossAccountTrusts > 0, hint: 'Roles assumable from outside the account' },
    { label: 'Primitive roles', value: s.primitiveRoles, bad: s.primitiveRoles > 0, hint: 'Broad Owner, Editor or Contributor grants' },
    { label: 'Public resources', value: s.publicResources, bad: s.publicResources > 0, hint: 'Resource policies that grant access to everyone' },
    { label: 'Owner sprawl', value: s.ownerSprawl, bad: s.ownerSprawl > 0, hint: 'Subscriptions or projects with too many owners' },
  ];
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5 2xl:grid-cols-9">
        {tiles.map((t) => (
          <Card key={t.label} className="px-3 py-2.5" title={t.hint}>
            <div className="text-[11px] font-medium text-zinc-500">{t.label}</div>
            <div className={clsx('tabular mt-0.5 text-xl font-semibold', t.bad ? 'text-rose-300' : 'text-zinc-50')}>{formatNumber(t.value)}</div>
          </Card>
        ))}
      </div>
      <Principals principals={data.principals} />
      <SectionCard title="Open identity findings" description="Failing identity and access checks across every account." bodyClassName="">
        <FindingsTable findings={data.findings} empty={<EmptyState compact icon={<ShieldCheck />} title="No identity findings" description="Every identity check passes." />} />
      </SectionCard>
    </div>
  );
}

function Principals({ principals }: { principals: IdentityPrincipal[] }) {
  const navigate = useNavigate();
  const [view, setView] = useState<View>('risky');
  const [search, setSearch] = useState('');
  const counts = useMemo(
    () => ({
      risky: principals.filter((p) => p.risks.length > 0).length,
      admins: principals.filter((p) => p.admin).length,
      'no-mfa': principals.filter((p) => p.mfa === false).length,
      escalation: principals.filter((p) => p.escalations.length > 0).length,
      all: principals.length,
    }),
    [principals],
  );
  const needle = search.trim().toLowerCase();
  const shown = principals.filter((p) => {
    if (view === 'risky' && !p.risks.length) return false;
    if (view === 'admins' && !p.admin) return false;
    if (view === 'no-mfa' && p.mfa !== false) return false;
    if (view === 'escalation' && !p.escalations.length) return false;
    return !needle || p.name.toLowerCase().includes(needle) || p.accountName.toLowerCase().includes(needle);
  });
  return (
    <SectionCard
      title="Principals"
      description="Ranked by the riskiest open identity finding."
      bodyClassName=""
      actions={<SearchInput value={search} onChange={setSearch} placeholder="Search principals…" className="sm:w-56" />}
    >
      <div className="border-b border-zinc-800/70 px-4 py-2.5">
        <SegmentedControl<View>
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { value: 'risky', label: 'With findings', count: counts.risky },
            { value: 'admins', label: 'Admins', count: counts.admins },
            { value: 'no-mfa', label: 'No MFA', count: counts['no-mfa'] },
            { value: 'escalation', label: 'Can escalate', count: counts.escalation },
            { value: 'all', label: 'All', count: counts.all },
          ]}
        />
      </div>
      {shown.length ? (
        <Table className="[&>table]:table-fixed [&>table]:min-w-[66rem]">
          <THead>
            <TH>Principal</TH>
            <TH className="w-24">Admin</TH>
            <TH className="w-16">MFA</TH>
            <TH className="w-44">Access keys</TH>
            <TH className="w-28">Last used</TH>
            <TH className="w-[30%]">Risks</TH>
            <TH className="w-24">Risk</TH>
          </THead>
          <tbody>
            {shown.map((p) => {
              const worst = maxSeverity(p.risks.map((r) => r.severity));
              const stale = p.keys.filter((k) => k.active && (k.ageDays > STALE_KEY_DAYS || (k.lastUsedAt !== null && Date.now() - Date.parse(k.lastUsedAt) > STALE_KEY_DAYS * 86_400_000)));
              return (
                <TR key={p.id} onClick={() => navigate(`${BASE}/inventory/${p.id}`)}>
                  <TD>
                    <div className="truncate text-[13px] font-medium text-zinc-100" title={p.name}>
                      {p.name}
                    </div>
                    <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
                      <ProviderBadge provider={p.provider} className="!px-1 !py-0 text-[10px]" />
                      <span className="truncate">
                        {KIND_LABELS[p.kind]} · {resourceTypeLabel(p.type)} · {p.accountName}
                      </span>
                    </div>
                  </TD>
                  <TD>
                    {p.admin ? (
                      <Badge tone="amber" icon={<Crown />}>
                        Admin
                      </Badge>
                    ) : (
                      <span className="text-xs text-zinc-600">—</span>
                    )}
                  </TD>
                  <TD>
                    {p.mfa === null ? (
                      <span className="text-xs text-zinc-600">n/a</span>
                    ) : p.mfa ? (
                      <CircleCheck className="size-4 text-emerald-400" aria-label="MFA enabled" />
                    ) : (
                      <CircleX className="size-4 text-rose-400" aria-label="No MFA" />
                    )}
                  </TD>
                  <TD className="text-xs">
                    {p.keys.length ? (
                      <div className="flex items-center gap-1.5 whitespace-nowrap text-zinc-300">
                        <KeyRound className="size-3.5 shrink-0 text-zinc-500" />
                        {pluralize(p.keys.filter((k) => k.active).length, 'active key')}
                        {stale.length > 0 && <Badge tone="rose">{stale.length} stale</Badge>}
                      </div>
                    ) : (
                      <span className="text-zinc-600">None</span>
                    )}
                  </TD>
                  <TD className="text-xs text-zinc-400">
                    <RelativeTime value={p.lastUsedAt} fallback="Never" />
                  </TD>
                  <TD>
                    {p.risks.length ? (
                      <div className="flex min-w-0 items-center gap-2">
                        {worst && <SeverityBadge severity={worst} />}
                        <span className="truncate text-xs text-zinc-300" title={p.risks.map((r) => r.title).join('\n')}>
                          {p.risks[0]!.title}
                          {p.risks.length > 1 && <span className="text-zinc-500"> +{p.risks.length - 1}</span>}
                        </span>
                      </div>
                    ) : p.escalations.length ? (
                      <div className="truncate text-xs text-amber-300/90" title={p.escalations.join('\n')}>
                        {p.escalations[0]}
                      </div>
                    ) : (
                      <span className="text-xs text-emerald-400/80">None</span>
                    )}
                  </TD>
                  <TD>{p.risks.length ? <RiskMeter score={p.riskScore} /> : <span className="text-xs text-zinc-600">—</span>}</TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      ) : (
        <EmptyState compact icon={<ShieldCheck />} title="No principals here" description={principals.length ? 'Nothing matches this view.' : 'Identity resources appear after the first scan.'} />
      )}
    </SectionCard>
  );
}
