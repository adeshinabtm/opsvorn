import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Activity, Boxes, Package, Scale } from 'lucide-react';
import { Badge } from '../../components/ui';
import { EmptyState, PageHeader, QueryState, RelativeTime, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { formatNumber } from '../../lib/format';
import { useLibraries, useLicenses, useRuntimeDependencies, type LibraryList } from './api';
import { useAppsecServiceNames } from './Findings';
import { AppsecNav, FilterChip, LICENSE_CATEGORY_LABEL, LICENSE_CATEGORY_TONE, Pager, SeverityBadge, usePage, useParam } from './util';

const LIMIT = 100;
type Tab = 'libraries' | 'licenses' | 'runtime';

export default function Libraries() {
  useDocumentTitle('Libraries');
  const [tab, setTab] = useParam('tab', 'libraries');
  const licenses = useLicenses();
  return (
    <div>
      <PageHeader
        title="Libraries"
        icon={<Boxes />}
        description="Every third-party package across your services, from uploaded SBOMs and lockfiles and from the dependencies services report at runtime."
      />
      <AppsecNav />
      <Tabs<Tab>
        className="mb-4"
        value={tab as Tab}
        onChange={(v) => setTab(v)}
        tabs={[
          { value: 'libraries', label: 'Packages', icon: <Package /> },
          { value: 'licenses', label: 'Licenses', icon: <Scale />, count: licenses.data?.licenses.length },
          { value: 'runtime', label: 'Loaded at runtime', icon: <Activity /> },
        ]}
      />
      {tab === 'licenses' ? <LicensesTab /> : tab === 'runtime' ? <RuntimeTab /> : <LibrariesTab />}
    </div>
  );
}

function LibrariesTab() {
  const [qParam, setQ] = useParam('q');
  const [ecosystem, setEcosystem] = useParam('ecosystem');
  const [service, setService] = useParam('service');
  const [license, setLicense] = useParam('license');
  const [vulnerable, setVulnerable] = useParam('vulnerable');
  const [direct, setDirect] = useParam('direct');
  const [offset, setOffset] = usePage(LIMIT);
  const [search, setSearch] = useState(qParam);
  const q = useDebounced(search, 300);
  useEffect(() => {
    if (q !== qParam) setQ(q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  const services = useAppsecServiceNames();
  const list = useLibraries({
    q: qParam || undefined,
    ecosystem: ecosystem || undefined,
    service: service || undefined,
    license: license || undefined,
    vulnerable: vulnerable ? 'true' : undefined,
    direct: direct ? 'true' : undefined,
    limit: LIMIT,
    offset,
  });
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search packages…" />
        <Select
          className="w-40"
          aria-label="Ecosystem"
          value={ecosystem}
          onChange={(e) => setEcosystem(e.target.value)}
          placeholder="All ecosystems"
          options={(list.data?.ecosystems ?? []).map((e) => ({ value: e.ecosystem, label: `${e.ecosystem} (${formatNumber(e.count)})` }))}
        />
        <Select
          className="w-44"
          aria-label="Service"
          value={service}
          onChange={(e) => setService(e.target.value)}
          placeholder="All services"
          options={services.map((s) => ({ value: s, label: s }))}
        />
        <FilterChip active={vulnerable === '1'} onClick={() => setVulnerable(vulnerable ? '' : '1')}>
          Vulnerable only
        </FilterChip>
        <FilterChip active={direct === '1'} onClick={() => setDirect(direct ? '' : '1')}>
          Direct dependencies
        </FilterChip>
        {license && (
          <FilterChip active onClick={() => setLicense('')}>
            License: {license} ✕
          </FilterChip>
        )}
      </div>
      <QueryState query={list}>{(data) => <LibraryTable data={data} offset={offset} onOffset={setOffset} />}</QueryState>
    </>
  );
}

function LibraryTable({ data, offset, onOffset }: { data: LibraryList; offset: number; onOffset: (o: number) => void }) {
  if (!data.libraries.length) {
    return (
      <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40">
        <EmptyState
          icon={<Package />}
          title="No packages"
          description="Upload an SBOM or a lockfile for a service, or clear the filters."
          action={
            <Link to="/app-security/sboms?upload=1" className="text-xs text-accent-300 hover:text-accent-200">
              Upload an SBOM
            </Link>
          }
        />
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
      <Table>
        <THead>
          <TH>Package</TH>
          <TH>Version</TH>
          <TH>License</TH>
          <TH>Type</TH>
          <TH>Services</TH>
          <TH>Vulnerabilities</TH>
          <TH>Fixed in</TH>
        </THead>
        <tbody>
          {data.libraries.map((l) => (
            <TR key={`${l.ecosystem}|${l.name}|${l.version}`}>
              <TD className="max-w-80">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-[13px] text-zinc-100" title={l.purl ?? undefined}>
                    {l.name}
                  </span>
                  {l.runtime && (
                    <Badge tone="sky" icon={<Activity />} title="Reported loaded by a running service">
                      Runtime
                    </Badge>
                  )}
                </div>
                <div className="text-[11px] text-zinc-500">{l.ecosystem}</div>
              </TD>
              <TD className="font-mono text-xs text-zinc-300">{l.version}</TD>
              <TD>
                {l.license ? (
                  <Badge tone={LICENSE_CATEGORY_TONE[l.licenseCategory]} title={LICENSE_CATEGORY_LABEL[l.licenseCategory]}>
                    {l.license}
                  </Badge>
                ) : (
                  <span className="text-xs text-zinc-600">Unknown</span>
                )}
              </TD>
              <TD className="text-xs text-zinc-400">
                {l.direct ? 'Direct' : 'Transitive'}
                {l.dev && <span className="text-zinc-600"> · dev</span>}
              </TD>
              <TD className="max-w-56 truncate text-xs text-zinc-400" title={l.services.join(', ')}>
                {l.services.join(', ')}
              </TD>
              <TD>
                {l.vulns > 0 && l.maxSeverity ? (
                  <Link to={`/app-security/findings?kind=vulnerability&q=${encodeURIComponent(l.name)}&status=all`} className="inline-flex items-center gap-1.5">
                    <SeverityBadge severity={l.maxSeverity} />
                    <span className="tabular text-xs text-zinc-400">{l.vulns}</span>
                  </Link>
                ) : (
                  <span className="text-xs text-zinc-600">None</span>
                )}
              </TD>
              <TD className="font-mono text-xs text-emerald-300">{l.fixedVersion ?? ''}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
      <Pager offset={offset} limit={LIMIT} total={data.total} onOffset={onOffset} />
    </div>
  );
}

function LicensesTab() {
  const q = useLicenses();
  const [, setParams] = useSearchParams();
  return (
    <QueryState query={q}>
      {(data) =>
        data.licenses.length === 0 ? (
          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40">
            <EmptyState icon={<Scale />} title="No licenses yet" description="Licenses come from the SBOMs and lockfiles you upload." />
          </div>
        ) : (
          <>
            <p className="mb-3 text-xs text-zinc-500">
              Denied by policy: <span className="font-mono text-zinc-300">{data.deny.length ? data.deny.join(', ') : 'nothing'}</span> ·{' '}
              <Link to="/app-security/settings" className="text-accent-300 hover:text-accent-200">
                Edit the license policy
              </Link>
            </p>
            <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
              <Table>
                <THead>
                  <TH>License</TH>
                  <TH>Category</TH>
                  <TH>Policy</TH>
                  <TH className="text-right">Packages</TH>
                  <TH>Services</TH>
                  <TH>Examples</TH>
                </THead>
                <tbody>
                  {data.licenses.map((l) => (
                    <TR
                      key={l.license}
                      onClick={() => setParams(l.license ? { license: l.license } : {})}
                    >
                      <TD className="font-mono text-[13px] text-zinc-100">{l.license || 'Unknown'}</TD>
                      <TD>
                        <Badge tone={LICENSE_CATEGORY_TONE[l.category]}>{LICENSE_CATEGORY_LABEL[l.category]}</Badge>
                      </TD>
                      <TD>{l.denied ? <Badge tone="rose">Denied</Badge> : <span className="text-xs text-zinc-500">Allowed</span>}</TD>
                      <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(l.packages)}</TD>
                      <TD className="max-w-56 truncate text-xs text-zinc-400" title={l.services.join(', ')}>
                        {l.services.join(', ')}
                      </TD>
                      <TD className="max-w-72 truncate font-mono text-[11px] text-zinc-500">{l.examples.join(', ')}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          </>
        )
      }
    </QueryState>
  );
}

const RUNTIME_SOURCE: Record<string, string> = { runtime: 'Runtime report', stack: 'Stack trace', scope: 'Instrumentation scope' };

function RuntimeTab() {
  const [service, setService] = useParam('service');
  const services = useAppsecServiceNames();
  const q = useRuntimeDependencies(service || undefined);
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select className="w-44" aria-label="Service" value={service} onChange={(e) => setService(e.target.value)} placeholder="All services" options={services.map((s) => ({ value: s, label: s }))} />
        <p className="text-xs text-zinc-500">
          Packages seen at runtime: from the <span className="font-mono text-zinc-400">appsec.dependencies</span> resource attribute, instrumentation scopes and production stack traces. Vulnerable packages
          seen here are marked reachable.
        </p>
      </div>
      <QueryState query={q}>
        {(data) =>
          data.dependencies.length === 0 ? (
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40">
              <EmptyState icon={<Activity />} title="Nothing reported yet" description="Services that send traces with dependency metadata or stack traces show up here." />
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
              <Table>
                <THead>
                  <TH>Package</TH>
                  <TH>Version</TH>
                  <TH>Service</TH>
                  <TH>Environment</TH>
                  <TH>Evidence</TH>
                  <TH>Last seen</TH>
                </THead>
                <tbody>
                  {data.dependencies.map((d) => (
                    <TR key={`${d.service}|${d.ecosystem}|${d.name}|${d.env}`}>
                      <TD>
                        <span className="font-mono text-[13px] text-zinc-100">{d.name}</span>
                        <div className="text-[11px] text-zinc-500">{d.ecosystem}</div>
                      </TD>
                      <TD className="font-mono text-xs text-zinc-300">{d.version || '—'}</TD>
                      <TD className="text-xs text-zinc-300">{d.service}</TD>
                      <TD className="text-xs text-zinc-400">{d.env || '—'}</TD>
                      <TD className="text-xs text-zinc-400">{RUNTIME_SOURCE[d.source] ?? d.source}</TD>
                      <TD className="text-xs text-zinc-400">
                        <RelativeTime value={d.lastSeen} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          )
        }
      </QueryState>
    </>
  );
}
