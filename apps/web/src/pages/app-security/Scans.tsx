import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { ChevronDown, ChevronRight, FileCode2, KeyRound, ScanSearch } from 'lucide-react';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { CodeBlock, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SearchInput, Select, SegmentedControl, Textarea } from '../../components/form';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { appsecApi, useRules, useScans, type AppsecScan, type RuleCatalog, type ScanIssue, type ScanResult } from './api';
import { useAppsecServiceNames } from './Findings';
import { AppsecNav, FileDrop, Pager, SeverityBadge, usePage, useParam } from './util';

type Kind = 'iac' | 'secrets';

const MAX_SCAN_BYTES = 10 * 1024 * 1024;

const IAC_FORMAT_LABEL: Record<string, string> = { kubernetes: 'Kubernetes', 'terraform-plan': 'Terraform plan', dockerfile: 'Dockerfile', text: 'Text' };
const SOURCE_LABEL: Record<string, string> = { ci: 'CI', api: 'API', ui: 'UI' };

const findingsLink = (kind: Kind, service: string | null, filename: string) => {
  const p = new URLSearchParams({ kind: kind === 'iac' ? 'iac' : 'secret', status: 'all' });
  if (service) p.set('service', service);
  p.set('q', filename);
  return `/app-security/findings?${p}`;
};

export default function Scans() {
  useDocumentTitle('IaC & secrets');
  const canWrite = useCan('responder');
  return (
    <div>
      <PageHeader
        title="IaC & secrets"
        icon={<ScanSearch />}
        description="Scan Terraform plans, Kubernetes manifests and Dockerfiles for misconfigurations, and any text for leaked credentials. Issues become findings; rescanning the same file for the same service closes what you fixed."
      />
      <AppsecNav />
      <div className="space-y-4">
        <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          {canWrite ? (
            <ScanForm />
          ) : (
            <SectionCard title="Run a scan">
              <p className="text-[13px] text-zinc-400">Responders and admins can scan artifacts. Ask one to run the scan, or use an API key from CI.</p>
            </SectionCard>
          )}
          <CiCard />
        </div>
        <ScanList />
        <RulesCard />
      </div>
    </div>
  );
}

function ScanForm() {
  const services = useAppsecServiceNames();
  const listId = useId();
  const [kind, setKind] = useState<Kind>('iac');
  const [service, setService] = useState('');
  const [format, setFormat] = useState('');
  const [filename, setFilename] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [paste, setPaste] = useState('');
  const [result, setResult] = useState<ScanResult | null>(null);
  const scan = useAction(
    async () => {
      const content = file ? await file.text() : paste;
      return appsecApi.scan({
        kind,
        content,
        service: service.trim() || undefined,
        filename: filename.trim() || file?.name || undefined,
        format: kind === 'iac' && format ? format : undefined,
      });
    },
    {
      invalidate: ['appsec'],
      success: (r) => (r.issues.length ? `${pluralize(r.issues.length, 'issue')} found in ${r.scan.filename}` : `No issues in ${r.scan.filename}`),
      onSuccess: setResult,
    },
  );
  const ready = Boolean(file || paste.trim());
  const reset = () => {
    setFile(null);
    setPaste('');
    setFilename('');
    setResult(null);
  };

  return (
    <SectionCard
      title="Run a scan"
      actions={
        <SegmentedControl<Kind>
          size="sm"
          value={kind}
          onChange={(v) => {
            setKind(v);
            setResult(null);
          }}
          options={[
            { value: 'iac', label: 'IaC' },
            { value: 'secrets', label: 'Secrets' },
          ]}
        />
      }
    >
      {result ? (
        <ScanResultView result={result} onReset={reset} />
      ) : (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Service" hint="Optional. Scopes the findings.">
              <Input value={service} onChange={(e) => setService(e.target.value)} list={listId} placeholder="checkout" />
              <datalist id={listId}>
                {services.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </Field>
            <Field label="File name" hint="Used to match rescans.">
              <Input value={filename} onChange={(e) => setFilename(e.target.value)} placeholder={file?.name ?? (kind === 'iac' ? 'deploy/app.yaml' : '.env')} mono />
            </Field>
            {kind === 'iac' ? (
              <Field label="Format">
                <Select
                  value={format}
                  onChange={(e) => setFormat(e.target.value)}
                  options={[
                    { value: '', label: 'Detect automatically' },
                    { value: 'kubernetes', label: 'Kubernetes (YAML or JSON)' },
                    { value: 'terraform-plan', label: 'Terraform plan (JSON)' },
                    { value: 'dockerfile', label: 'Dockerfile' },
                  ]}
                />
              </Field>
            ) : (
              <Field label="Format">
                <Input value="Any text: source, config, .env, logs, diffs" disabled />
              </Field>
            )}
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <FileDrop
              compact
              file={file}
              onFile={(f) => {
                setFile(f);
                setPaste('');
              }}
              maxBytes={MAX_SCAN_BYTES}
              hint={kind === 'iac' ? 'terraform show -json plan.out, Kubernetes manifests, or a Dockerfile. Up to 10 MB.' : 'Any text file up to 10 MB. Matches are redacted before they are stored.'}
            />
            <Textarea
              mono
              rows={6}
              value={paste}
              onChange={(e) => {
                setPaste(e.target.value);
                setFile(null);
              }}
              placeholder={kind === 'iac' ? 'Or paste a manifest, plan or Dockerfile…' : 'Or paste text to check for credentials…'}
              aria-label="Artifact content"
            />
          </div>
          <div className="flex justify-end">
            <Button variant="primary" icon={kind === 'iac' ? <FileCode2 /> : <KeyRound />} disabled={!ready} loading={scan.isPending} onClick={() => scan.mutate()}>
              {kind === 'iac' ? 'Scan for misconfigurations' : 'Scan for secrets'}
            </Button>
          </div>
        </div>
      )}
    </SectionCard>
  );
}

function ScanResultView({ result, onReset }: { result: ScanResult; onReset: () => void }) {
  const { scan, issues, findings } = result;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
        <span className="font-mono text-zinc-100">{scan.filename}</span>
        <Badge tone="neutral">{IAC_FORMAT_LABEL[scan.format] ?? scan.format}</Badge>
        {scan.service && <span className="text-zinc-400">{scan.service}</span>}
        <span className="text-zinc-400">
          {findings.opened} opened · {findings.reopened} reopened · {findings.fixed} fixed
        </span>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" onClick={onReset}>
            Scan another
          </Button>
          {issues.length > 0 && (
            <ButtonLink size="sm" variant="secondary" to={findingsLink(scan.kind, scan.service, scan.filename)}>
              View findings
            </ButtonLink>
          )}
        </div>
      </div>
      {issues.length === 0 ? (
        <EmptyState compact icon={<ScanSearch />} title="No issues found" description={findings.fixed ? `${pluralize(findings.fixed, 'earlier finding')} closed as fixed.` : undefined} />
      ) : (
        <IssueList issues={issues} />
      )}
    </div>
  );
}

function IssueList({ issues }: { issues: ScanIssue[] }) {
  const [open, setOpen] = useState<number | null>(0);
  return (
    <ul className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800">
      {issues.map((i, n) => (
        <li key={`${i.rule}-${i.resource}-${i.line ?? n}`}>
          <button type="button" className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-zinc-800/30" onClick={() => setOpen(open === n ? null : n)}>
            {open === n ? <ChevronDown className="size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-500" />}
            <SeverityBadge severity={i.severity} />
            <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{i.title}</span>
            <span className="hidden truncate font-mono text-[11px] text-zinc-500 sm:block">{i.location}</span>
          </button>
          {open === n && (
            <div className="space-y-2 px-9 pb-3 text-[13px]">
              <p className="text-zinc-300">{i.message}</p>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-500">
                <span>
                  Rule <span className="font-mono text-zinc-300">{i.rule}</span>
                </span>
                <span>
                  Resource <span className="font-mono text-zinc-300">{i.resource}</span>
                </span>
              </div>
              {i.preview && <CodeBlock code={i.preview} wrap />}
              <p className="rounded-md border border-emerald-500/20 bg-emerald-500/[0.05] px-3 py-2 text-xs text-emerald-100/90">{i.remediation}</p>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function CiCard() {
  const origin = window.location.origin;
  const code = [
    '# Terraform: scan the plan before apply',
    'terraform show -json plan.out > plan.json',
    'curl -fsS -X POST -H "Authorization: Bearer $OPSVORN_API_KEY" \\',
    '  --data-binary @plan.json \\',
    `  "${origin}/api/v1/appsec/scans?kind=iac&service=checkout&filename=plan.json&source=ci"`,
    '',
    '# Secrets: scan the changes in a pull request',
    'git diff origin/main... | curl -fsS -X POST \\',
    '  -H "Authorization: Bearer $OPSVORN_API_KEY" --data-binary @- \\',
    `  "${origin}/api/v1/appsec/scans?kind=secrets&service=checkout&filename=pr.diff&source=ci"`,
  ].join('\n');
  return (
    <SectionCard
      title="From CI"
      description={
        <>
          Post the raw artifact with a responder{' '}
          <Link to="/profile?tab=api-keys" className="text-accent-300 hover:underline">
            API key
          </Link>
          . The response lists the issues; fail the build with <span className="font-mono">jq -e &apos;.issues | length == 0&apos;</span>.
        </>
      }
    >
      <CodeBlock code={code} />
    </SectionCard>
  );
}

function ScanList() {
  const [kind, setKind] = useParam('kind');
  const [offset, setOffset] = usePage(50);
  const q = useScans({ kind: kind || undefined, limit: 50, offset });
  return (
    <SectionCard
      title="Recent scans"
      actions={
        <SegmentedControl
          size="sm"
          value={kind || 'all'}
          onChange={(v) => setKind(v === 'all' ? null : v)}
          options={[
            { value: 'all', label: 'All' },
            { value: 'iac', label: 'IaC' },
            { value: 'secrets', label: 'Secrets' },
          ]}
        />
      }
      bodyClassName="p-0"
    >
      <QueryState query={q}>
        {({ scans, total }) =>
          scans.length === 0 ? (
            <EmptyState compact icon={<ScanSearch />} title="No scans yet" description="Scan an artifact above or from CI." />
          ) : (
            <>
              <Table>
                <THead>
                  <TH>File</TH>
                  <TH>Type</TH>
                  <TH>Service</TH>
                  <TH>Issues</TH>
                  <TH>Source</TH>
                  <TH>Scanned</TH>
                </THead>
                <tbody>
                  {scans.map((s) => (
                    <ScanRow key={s.id} s={s} />
                  ))}
                </tbody>
              </Table>
              <Pager offset={offset} limit={50} total={total} onOffset={setOffset} />
            </>
          )
        }
      </QueryState>
    </SectionCard>
  );
}

function ScanRow({ s }: { s: AppsecScan }) {
  return (
    <TR>
      <TD className="max-w-[22rem]">
        <Link to={findingsLink(s.kind, s.service, s.filename)} className="block truncate font-mono text-[13px] text-zinc-100 hover:text-accent-300" title={s.filename}>
          {s.filename}
        </Link>
      </TD>
      <TD>
        <Badge tone={s.kind === 'iac' ? 'sky' : 'violet'} icon={s.kind === 'iac' ? <FileCode2 /> : <KeyRound />}>
          {s.kind === 'iac' ? (IAC_FORMAT_LABEL[s.format] ?? s.format) : 'Secrets'}
        </Badge>
      </TD>
      <TD className="text-[13px] text-zinc-300">{s.service ?? <span className="text-zinc-500">—</span>}</TD>
      <TD>
        {s.findings ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="tabular text-[13px] text-rose-300">{s.findings}</span>
            {s.rules.slice(0, 3).map((r) => (
              <span key={r} className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                {r}
              </span>
            ))}
            {s.rules.length > 3 && <span className="text-[11px] text-zinc-500">+{s.rules.length - 3}</span>}
          </div>
        ) : (
          <span className="text-[13px] text-emerald-400">Clean</span>
        )}
      </TD>
      <TD className="text-xs text-zinc-400">
        {SOURCE_LABEL[s.source] ?? s.source}
        {s.createdBy && <span className="text-zinc-500"> · {s.createdBy}</span>}
      </TD>
      <TD className="text-xs whitespace-nowrap text-zinc-400">
        <RelativeTime value={s.createdAt} />
      </TD>
    </TR>
  );
}

type RuleTab = 'iac' | 'secrets';

function RulesCard() {
  const q = useRules();
  const [tab, setTab] = useState<RuleTab>('iac');
  const [search, setSearch] = useState('');
  return (
    <SectionCard title="Rules" description="What each scanner checks. Severity maps to the findings workflow and SLA." actions={<SearchInput value={search} onChange={setSearch} placeholder="Search rules" className="sm:w-56" />}>
      <QueryState query={q}>
        {(rules) => (
          <>
            <Tabs<RuleTab>
              value={tab}
              onChange={setTab}
              className="mb-3"
              tabs={[
                { value: 'iac', label: 'IaC', count: rules.iac.length },
                { value: 'secrets', label: 'Secrets', count: rules.secrets.length },
              ]}
            />
            <RuleTable rules={rules} tab={tab} search={search} />
          </>
        )}
      </QueryState>
    </SectionCard>
  );
}

function RuleTable({ rules, tab, search }: { rules: RuleCatalog; tab: RuleTab; search: string }) {
  const rows = useMemo(() => {
    const list = tab === 'iac' ? rules.iac.map((r) => ({ ...r, target: IAC_FORMAT_LABEL[r.target] ?? r.target })) : rules.secrets.map((r) => ({ ...r, target: '' }));
    const needle = search.trim().toLowerCase();
    return needle ? list.filter((r) => `${r.id} ${r.title} ${r.target} ${r.remediation}`.toLowerCase().includes(needle)) : list;
  }, [rules, tab, search]);
  if (!rows.length) return <EmptyState compact icon={<ScanSearch />} title="No matching rules" />;
  return (
    <div className="-mx-4 -mb-4 border-t border-zinc-800">
      <Table>
        <THead>
          <TH>Rule</TH>
          <TH>Severity</TH>
          {tab === 'iac' && <TH>Target</TH>}
          <TH>Fix</TH>
        </THead>
        <tbody>
          {rows.map((r) => (
            <TR key={r.id}>
              <TD className="max-w-[20rem]">
                <div className="text-[13px] text-zinc-200">{r.title}</div>
                <div className="font-mono text-[11px] text-zinc-500">{r.id}</div>
              </TD>
              <TD>
                <SeverityBadge severity={r.severity} />
              </TD>
              {tab === 'iac' && <TD className="text-xs whitespace-nowrap text-zinc-400">{r.target}</TD>}
              <TD className="text-xs text-zinc-400">{r.remediation}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
