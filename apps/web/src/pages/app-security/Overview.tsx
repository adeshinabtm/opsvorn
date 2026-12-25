import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Activity, Bell, Boxes, Bug, Database, FileCode2, Play, Radar, ShieldAlert, ShieldCheck, Upload, Waypoints } from 'lucide-react';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { CodeBlock, PageHeader, QueryState, SectionCard, Stat, Table, TD, TH, THead, TR, RelativeTime } from '../../components/data';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { useCan } from '../../lib/auth';
import { formatNumber, pluralize } from '../../lib/format';
import { appsecApi, useAppsecOverview, type AppsecOverview } from './api';
import { FindingsTrendChart } from './charts';
import { AppsecNav, BreakableName, KIND_ICON, KIND_PLURAL, RuleBadge, SEVERITIES, SEVERITY_FILL, SeverityBadge, SeverityBar, SeverityCountsInline, ciSnippet, vulnSummary } from './util';

export default function Overview() {
  useDocumentTitle('App & API security');
  const q = useAppsecOverview();
  const admin = useCan('admin');
  const run = useAction(() => appsecApi.runScanner(), {
    invalidate: ['appsec'],
    success: (s) => `Scanned ${pluralize(s.spans, 'span')} and ${pluralize(s.logs, 'log')}: ${pluralize(s.detections, 'detection')}`,
  });
  return (
    <div>
      <PageHeader
        title="App & API security"
        icon={<ShieldCheck />}
        description="Vulnerable and non-compliant dependencies, IaC and secret leaks, your API attack surface, and live attacks detected in traces and logs."
        actions={
          <>
            <ButtonLink to="/app-security/settings#cve-notices" icon={<Bell />}>CVE notices</ButtonLink>
            {admin && (
              <Button variant="secondary" icon={<Play />} loading={run.isPending} onClick={() => run.mutate()}>
                Scan traffic now
              </Button>
            )}
            <ButtonLink to="/app-security/sboms?upload=1" variant="primary" icon={<Upload />}>
              Upload SBOM
            </ButtonLink>
          </>
        }
      />
      <AppsecNav />
      <QueryState query={q}>{(o) => (isEmpty(o) ? <SetupGuide /> : <OverviewBody o={o} />)}</QueryState>
    </div>
  );
}

const isEmpty = (o: AppsecOverview) => o.sbom.services === 0 && o.findings.open === 0 && o.api.endpoints === 0 && o.attacks.openSignals === 0 && o.attacks.events24h === 0;

function OverviewBody({ o }: { o: AppsecOverview }) {
  const f = o.findings;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Open findings"
          icon={<Bug />}
          value={formatNumber(f.open)}
          tone={f.severity.critical ? 'rose' : f.severity.high ? 'amber' : 'neutral'}
          sub={`${f.severity.critical} critical · ${f.severity.high} high · ${f.new7d} new this week`}
          to="/app-security/findings"
        />
        <Stat
          label="Reachable vulnerabilities"
          icon={<Activity />}
          value={formatNumber(f.reachable)}
          tone={f.reachable ? 'amber' : 'neutral'}
          sub="Vulnerable packages loaded at runtime"
          to="/app-security/findings?kind=vulnerability&reachable=1"
        />
        <Stat
          label="Open attack signals"
          icon={<Radar />}
          value={formatNumber(o.attacks.openSignals)}
          tone={o.attacks.openSignals ? 'rose' : 'neutral'}
          sub={`${formatNumber(o.attacks.events24h)} attack events in 24h · ${o.attacks.blocked} blocked`}
          to="/app-security/attacks"
        />
        <Stat
          label="API endpoints"
          icon={<Waypoints />}
          value={formatNumber(o.api.endpoints)}
          tone={o.api.zombie ? 'rose' : o.api.shadow ? 'amber' : 'neutral'}
          sub={`${o.api.shadow} shadow · ${o.api.zombie} zombie · ${o.api.unauthenticated} unauthenticated`}
          to="/app-security/api"
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <SectionCard
          className="lg:col-span-2"
          title="Open findings, last 30 days"
          description={`${f.fixed7d} fixed this week${f.meanTimeToFixDays !== null ? ` · mean time to fix ${pluralize(f.meanTimeToFixDays, 'day')}` : ''}`}
          actions={
            <div className="flex items-center gap-3 text-[11px] text-zinc-500">
              <Legend color="bg-[#818cf8]" label="Open" />
              <Legend color="bg-[#fb7185]/70" label="Opened" />
              <Legend color="bg-[#34d399]/70" label="Fixed" />
            </div>
          }
        >
          <FindingsTrendChart trend={o.trend} />
        </SectionCard>
        <SectionCard title="Breakdown" description="Open findings by severity and type">
          <SeverityBar counts={f.severity} className="h-2" />
          <div className="mt-3 grid grid-cols-2 gap-2">
            {SEVERITIES.map((s) => (
              <Link
                key={s}
                to={`/app-security/findings?severity=${s}`}
                className="flex items-center justify-between rounded-lg border border-zinc-800/80 px-3 py-2 text-xs transition-colors hover:border-zinc-700 hover:bg-zinc-800/30"
              >
                <span className="flex items-center gap-2 text-zinc-400">
                  <span className={`size-2 rounded-full ${SEVERITY_FILL[s]}`} />
                  {s[0]!.toUpperCase() + s.slice(1)}
                </span>
                <span className="tabular font-semibold text-zinc-100">{f.severity[s]}</span>
              </Link>
            ))}
          </div>
          <div className="mt-4 flex flex-col gap-1">
            {(['vulnerability', 'license', 'iac', 'secret'] as const).map((k) => (
              <Link
                key={k}
                to={`/app-security/findings?kind=${k}`}
                className="flex items-center justify-between rounded-md px-2 py-1.5 text-[13px] text-zinc-300 transition-colors hover:bg-zinc-800/40"
              >
                <span className="flex items-center gap-2 [&_svg]:size-3.5 [&_svg]:text-zinc-500">
                  {KIND_ICON[k]}
                  {KIND_PLURAL[k]}
                </span>
                <span className="tabular text-zinc-400">{f.kind[k]}</span>
              </Link>
            ))}
          </div>
        </SectionCard>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <SectionCard
          className="lg:col-span-2"
          title="Top vulnerabilities"
          description="Ranked by severity, reachability and blast radius"
          bodyClassName="p-0"
          actions={
            <ButtonLink to="/app-security/findings?kind=vulnerability" size="xs" variant="ghost">
              All findings
            </ButtonLink>
          }
        >
          {o.topVulnerabilities.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-zinc-500">No open vulnerabilities. Upload an SBOM or lockfile to start matching against OSV.</div>
          ) : (
            <Table>
              <THead>
                <TH>Vulnerability</TH>
                <TH>Package</TH>
                <TH>Severity</TH>
                <TH>Services</TH>
              </THead>
              <tbody>
                {o.topVulnerabilities.map((v) => (
                  <TR key={v.ruleId}>
                    <TD className="max-w-[15rem]">
                      <Link
                        to={`/app-security/vulnerabilities/${encodeURIComponent(v.ruleId)}`}
                        title={v.title}
                        className="block truncate text-[13px] text-zinc-100 hover:text-accent-200"
                      >
                        {vulnSummary(v.title, v.packageName)}
                      </Link>
                      <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-zinc-500">
                        {v.ruleId}
                        {v.reachable && (
                          <Badge tone="rose" icon={<Activity />} title="Loaded at runtime by at least one service">
                            Reachable
                          </Badge>
                        )}
                      </div>
                    </TD>
                    <TD className="max-w-[13rem]">
                      <div className="font-mono text-xs text-zinc-300">
                        {v.packageName ? <BreakableName name={v.packageName} /> : <span className="text-zinc-600">—</span>}
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-500">
                        {v.fixedVersion ? (
                          <>
                            Fix <span className="font-mono text-emerald-300">{v.fixedVersion}</span>
                          </>
                        ) : (
                          'No fix yet'
                        )}
                        {v.ecosystem && <span className="text-zinc-600"> · {v.ecosystem}</span>}
                      </div>
                    </TD>
                    <TD>
                      <SeverityBadge severity={v.severity} score={v.score} />
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      {v.services.slice(0, 2).map((s) => (
                        <div key={s} className="whitespace-nowrap">
                          {s}
                        </div>
                      ))}
                      {v.services.length > 2 && <div className="text-[11px] text-zinc-600">+{v.services.length - 2} more</div>}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>
        <SectionCard
          title="Attacks, last 24 hours"
          description={`${pluralize(o.attacks.events24h, 'event')} · ${pluralize(o.attacks.openSignals, 'open signal')}`}
          actions={
            <ButtonLink to="/app-security/attacks" size="xs" variant="ghost">
              Investigate
            </ButtonLink>
          }
        >
          {o.attacks.byRule.length === 0 ? (
            <div className="py-8 text-center text-xs text-zinc-500">No attacks detected in the last 24 hours.</div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {o.attacks.byRule.slice(0, 8).map((r) => {
                const max = o.attacks.byRule[0]!.count || 1;
                return (
                  <Link key={r.rule} to={`/app-security/attacks?rule=${r.rule}`} className="group block">
                    <div className="flex items-center justify-between gap-2">
                      <RuleBadge rule={r.rule} />
                      <span className="tabular text-xs text-zinc-400 group-hover:text-zinc-200">{formatNumber(r.count)}</span>
                    </div>
                    <div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-800">
                      <div className="h-full rounded-full bg-rose-500/70" style={{ width: `${Math.max(3, (r.count / max) * 100)}%` }} />
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
          <div className="mt-4 flex items-center justify-between rounded-lg border border-zinc-800/80 px-3 py-2 text-xs">
            <span className="flex items-center gap-2 text-zinc-400">
              <ShieldAlert className="size-3.5 text-zinc-500" />
              Blocked at the edge
            </span>
            <Link to="/app-security/denylist" className="tabular font-medium text-zinc-100 hover:text-accent-200">
              {pluralize(o.attacks.blocked, 'IP')}
            </Link>
          </div>
        </SectionCard>
      </div>

      <SectionCard title="Services" description="Open findings, attack signals and API exposure per service" bodyClassName="p-0">
        <Table>
          <THead>
            <TH>Service</TH>
            <TH>Open findings</TH>
            <TH className="w-40">Severity mix</TH>
            <TH className="text-right">Packages</TH>
            <TH>Last SBOM</TH>
            <TH className="text-right">Signals</TH>
            <TH className="text-right">Endpoints</TH>
            <TH className="text-right">Unauthenticated</TH>
          </THead>
          <tbody>
            {o.services.map((s) => (
              <TR key={s.service}>
                <TD>
                  <Link to={`/app-security/findings?service=${encodeURIComponent(s.service)}`} className="text-[13px] font-medium text-zinc-100 hover:text-accent-200">
                    {s.service}
                  </Link>
                  {s.team && <div className="text-[11px] text-zinc-500">{s.team}</div>}
                </TD>
                <TD>
                  <SeverityCountsInline counts={s.severity} />
                </TD>
                <TD>
                  <SeverityBar counts={s.severity} />
                </TD>
                <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(s.packages)}</TD>
                <TD className="text-xs text-zinc-400">
                  <RelativeTime value={s.lastSbomAt} fallback="Never" />
                </TD>
                <TD className="tabular text-right text-xs">
                  {s.openSignals ? (
                    <Link to={`/app-security/attacks?service=${encodeURIComponent(s.service)}`} className="font-medium text-rose-300 hover:text-rose-200">
                      {s.openSignals}
                    </Link>
                  ) : (
                    <span className="text-zinc-600">0</span>
                  )}
                </TD>
                <TD className="tabular text-right text-xs text-zinc-300">
                  {s.endpoints ? (
                    <Link to={`/app-security/api?service=${encodeURIComponent(s.service)}`} className="hover:text-accent-200">
                      {s.endpoints}
                    </Link>
                  ) : (
                    <span className="text-zinc-600">0</span>
                  )}
                </TD>
                <TD className="tabular text-right text-xs">{s.unauthenticated ? <span className="text-amber-300">{s.unauthenticated}</span> : <span className="text-zinc-600">0</span>}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      </SectionCard>

      <div className="grid gap-4 md:grid-cols-3">
        <MiniCard icon={<Boxes />} title="Software inventory" to="/app-security/libraries">
          <MiniRow label="Services with an SBOM" value={o.sbom.services} />
          <MiniRow label="Packages" value={formatNumber(o.sbom.packages)} />
          <MiniRow label="Last upload" value={<RelativeTime value={o.sbom.lastUploadAt} fallback="Never" />} />
        </MiniCard>
        <MiniCard icon={<Database />} title="Vulnerability database" to="/app-security/settings">
          <MiniRow label="Source" value={o.osv.mode === 'online' ? 'OSV.dev (online)' : 'Offline import'} />
          <MiniRow label="Advisories cached" value={formatNumber(o.osv.vulns)} />
          <MiniRow label="Last sync" value={<RelativeTime value={o.osv.lastSyncAt} fallback="Never" />} />
          {o.osv.lastError && <div className="mt-1 truncate text-xs text-rose-300" title={o.osv.lastError}>{o.osv.lastError}</div>}
        </MiniCard>
        <MiniCard icon={<Waypoints />} title="API attack surface" to="/app-security/api">
          <MiniRow label="Shadow endpoints" value={<span className={o.api.shadow ? 'text-amber-300' : undefined}>{o.api.shadow}</span>} />
          <MiniRow label="Zombie endpoints" value={<span className={o.api.zombie ? 'text-rose-300' : undefined}>{o.api.zombie}</span>} />
          <MiniRow label="Handling PII" value={o.api.pii} />
        </MiniCard>
      </div>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`size-2 rounded-sm ${color}`} />
      {label}
    </span>
  );
}

function MiniCard({ icon, title, to, children }: { icon: ReactNode; title: string; to: string; children: ReactNode }) {
  return (
    <SectionCard
      icon={icon}
      title={title}
      actions={
        <ButtonLink to={to} size="xs" variant="ghost">
          Open
        </ButtonLink>
      }
    >
      <div className="flex flex-col gap-1.5">{children}</div>
    </SectionCard>
  );
}

function MiniRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span className="text-zinc-500">{label}</span>
      <span className="tabular font-medium text-zinc-200">{value}</span>
    </div>
  );
}

function SetupGuide() {
  const steps = [
    {
      icon: <Boxes />,
      title: 'Upload an SBOM or lockfile',
      body: 'CycloneDX, SPDX, package-lock.json, pnpm-lock.yaml, yarn.lock, requirements.txt, poetry.lock, go.sum, Cargo.lock, Gemfile.lock and more. Packages are matched against OSV for vulnerabilities and against your license policy.',
      action: (
        <ButtonLink to="/app-security/sboms?upload=1" size="sm" variant="primary" icon={<Upload />}>
          Upload a file
        </ButtonLink>
      ),
    },
    {
      icon: <Waypoints />,
      title: 'Add your OpenAPI specs',
      body: 'Opsvorn builds the API inventory from traces. Upload a spec to flag shadow (undocumented), zombie (deprecated but live) and orphan endpoints.',
      action: (
        <ButtonLink to="/app-security/api" size="sm" variant="secondary">
          Open API inventory
        </ButtonLink>
      ),
    },
    {
      icon: <Radar />,
      title: 'Send traces and logs',
      body: 'Attack detection runs on the spans and logs you already send: injection payloads, scanners, credential stuffing and brute force. High-severity signals page on-call.',
      action: (
        <ButtonLink to="/app-security/settings" size="sm" variant="secondary">
          Configure detection
        </ButtonLink>
      ),
    },
    {
      icon: <FileCode2 />,
      title: 'Scan IaC and secrets',
      body: 'Check Kubernetes manifests, Terraform plans and Dockerfiles for misconfigurations, and any file for leaked credentials.',
      action: (
        <ButtonLink to="/app-security/scans" size="sm" variant="secondary">
          Run a scan
        </ButtonLink>
      ),
    },
  ];
  return (
    <div className="grid gap-4 lg:grid-cols-5">
      <div className="flex flex-col gap-3 lg:col-span-3">
        {steps.map((s, i) => (
          <div key={s.title} className="flex gap-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300 [&_svg]:size-4">{s.icon}</div>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold text-zinc-100">
                <span className="mr-2 text-zinc-500">{i + 1}.</span>
                {s.title}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-zinc-500">{s.body}</p>
              <div className="mt-3">{s.action}</div>
            </div>
          </div>
        ))}
      </div>
      <SectionCard className="lg:col-span-2" title="Upload from CI" description="Post the lockfile or SBOM your build produces on every merge to main.">
        <CodeBlock code={ciSnippet()} />
        <p className="mt-3 text-xs leading-relaxed text-zinc-500">
          Create an API key with the responder role under{' '}
          <Link to="/profile?tab=api-keys" className="text-accent-300 hover:text-accent-200">
            Profile → API keys
          </Link>
          . The format is detected from the file name and content; each upload replaces the previous one for the same service and manifest.
        </p>
      </SectionCard>
    </div>
  );
}
