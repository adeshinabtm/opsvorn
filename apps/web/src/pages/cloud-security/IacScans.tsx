import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, CircleCheck, CircleX, FileCode2, GitBranch, Plus, ScanSearch, Trash2, TriangleAlert, Upload } from 'lucide-react';
import { Fragment, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { IAC_FORMAT_LABELS, IAC_FORMATS, POSTURE_SEVERITIES, resourceTypeLabel, type IacFinding, type IacFormat, type IacScanDetail, type IacScanSource, type IacScanSummary, type PostureSeverity } from '@shared/posture';
import { CodeBlock, DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { useCan } from '../../lib/auth';
import { postureApi, useIacScan, useIacScans } from './api';
import { BASE, CspmHeader, EvidenceTable, frameworkShort, ProviderBadge, RemediationPanel, SeverityBadge, SeverityCounts } from './parts';

type FailOn = PostureSeverity | 'none';

const FAIL_ON_OPTIONS = [
  ...POSTURE_SEVERITIES.filter((s) => s !== 'info').map((s) => ({ value: s, label: `${s[0]!.toUpperCase()}${s.slice(1)} or above` })),
  { value: 'none', label: 'Never (report only)' },
];

const FAIL_ON_LABELS: Record<FailOn, string> = { critical: 'critical', high: 'high+', medium: 'medium+', low: 'low+', info: 'any', none: 'never' };

const EXAMPLE_MANIFEST = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: log-shipper
  namespace: observability
spec:
  replicas: 2
  selector:
    matchLabels:
      app: log-shipper
  template:
    metadata:
      labels:
        app: log-shipper
    spec:
      hostNetwork: true
      hostPID: true
      containers:
        - name: shipper
          image: fluent/fluent-bit:latest
          securityContext:
            privileged: true
            runAsUser: 0
          volumeMounts:
            - name: varlog
              mountPath: /var/log
      volumes:
        - name: varlog
          hostPath:
            path: /var/log
`;

const ciSnippet = (origin: string) => `# Scan a Terraform plan in CI and fail the job on high or critical findings.
terraform plan -out plan.out && terraform show -json plan.out > plan.json
curl -sf -X POST \\
  "${origin}/api/v1/posture/iac/scans?failOn=high&repo=$GITHUB_REPOSITORY&branch=$GITHUB_REF_NAME&commit=$GITHUB_SHA" \\
  -H "Authorization: Bearer $OPSVORN_API_KEY" \\
  -H "Content-Type: application/json" \\
  --data-binary @plan.json | jq -e '.passed' > /dev/null

# CloudFormation templates and Kubernetes manifests work the same way:
#   --data-binary @template.yaml -H "Content-Type: application/yaml"
# or send several files at once as {"files": [{"path": "...", "content": "..."}]}.`;

function ResultBadge({ scan }: { scan: Pick<IacScanSummary, 'passed' | 'failOn'> }) {
  return scan.passed ? (
    <Badge tone="emerald" icon={<CircleCheck />} title={`Fails on ${FAIL_ON_LABELS[scan.failOn]}`}>
      Passed
    </Badge>
  ) : (
    <Badge tone="rose" icon={<CircleX />} title={`Fails on ${FAIL_ON_LABELS[scan.failOn]}`}>
      Failed
    </Badge>
  );
}

/**
 * Where a scan's files came from. `stacked` puts the commit and pull request on a second line (tables);
 * `wrap` lets long values wrap instead of truncating (narrow cards).
 */
function SourceLine({ source, className, stacked, wrap }: { source: IacScanSource; className?: string; stacked?: boolean; wrap?: boolean }) {
  const parts = [source.repo, source.branch && `@${source.branch}`].filter(Boolean).join('');
  if (!parts && !source.commit && !source.pullRequest && !source.ci) return <span className={clsx('text-zinc-600', className)}>Uploaded manually</span>;
  const ref = [source.commit && source.commit.slice(0, 7), source.pullRequest && `PR ${source.pullRequest}`].filter(Boolean).join(' · ');
  const text = wrap ? 'min-w-0 break-all' : 'min-w-0 truncate';
  if (stacked) {
    return (
      <div className={clsx('min-w-0', className)}>
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranch className="size-3.5 shrink-0 text-zinc-500" />
          <span className={text} title={parts || source.ci || undefined}>
            {parts || source.ci}
          </span>
        </div>
        {ref && <div className="truncate pl-5 font-mono text-[11px] text-zinc-500">{ref}</div>}
      </div>
    );
  }
  return (
    <div className={clsx('flex min-w-0 gap-1.5', wrap ? 'items-start' : 'items-center', className)}>
      <GitBranch className={clsx('size-3.5 shrink-0 text-zinc-500', wrap && 'mt-0.5')} />
      <span className={text}>
        {parts || source.ci}
        {ref && <span className="text-zinc-500"> {ref}</span>}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------------------- list

export default function IacScans() {
  useDocumentTitle('IaC scanning · Cloud security');
  const scans = useIacScans();
  const canScan = useCan('responder');
  const [creating, setCreating] = useState(false);
  const [showCi, setShowCi] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      <CspmHeader
        section="iac"
        actions={
          <>
            <Button variant="secondary" icon={<FileCode2 />} onClick={() => setShowCi((v) => !v)}>
              {showCi ? 'Hide CI setup' : 'CI setup'}
            </Button>
            {canScan && (
              <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                New scan
              </Button>
            )}
          </>
        }
      />
      <p className="-mt-2 mb-4 max-w-3xl text-[13px] text-zinc-500">
        Scan Terraform plans, CloudFormation templates and Kubernetes manifests with the same rules that check your live cloud, so misconfigurations are caught in review instead of in production.
      </p>
      {showCi && (
        <SectionCard
          title="Scan from CI"
          description={
            <>
              Create an API key with the responder role under <Link to="/profile" className="text-indigo-300 hover:underline">your profile</Link>, store it as <code className="text-zinc-300">OPSVORN_API_KEY</code>, and add this step to the pipeline. The response carries <code className="text-zinc-300">passed</code> and <code className="text-zinc-300">exitCode</code>.
            </>
          }
          className="mb-4"
        >
          <CodeBlock code={ciSnippet(window.location.origin)} label="shell" />
        </SectionCard>
      )}
      {scans.isLoading ? (
        <LoadingState />
      ) : scans.error ? (
        <ErrorState error={scans.error} onRetry={() => void scans.refetch()} />
      ) : scans.data?.length ? (
        <Card className="overflow-hidden">
          <Table className="[&>table]:table-fixed [&>table]:min-w-[66rem]">
            <THead>
              <TH className="w-28">Result</TH>
              <TH>Scan</TH>
              <TH className="w-[22%]">Source</TH>
              <TH className="w-[20%]">Findings</TH>
              <TH className="w-24 text-right">Resources</TH>
              <TH className="w-24">Fails on</TH>
              <TH className="w-32">Scanned</TH>
            </THead>
            <tbody>
              {scans.data.map((s) => (
                <TR key={s.id} onClick={() => navigate(`${BASE}/iac/${s.id}`)}>
                  <TD>
                    <ResultBadge scan={s} />
                  </TD>
                  <TD>
                    <div className="truncate text-[13px] font-medium text-zinc-100" title={s.name}>
                      {s.name}
                    </div>
                    <div className="truncate text-[11px] text-zinc-500">{s.formats.map((f) => IAC_FORMAT_LABELS[f]).join(', ') || 'Unrecognized input'}</div>
                  </TD>
                  <TD className="text-xs text-zinc-300">
                    <SourceLine source={s.source} stacked />
                  </TD>
                  <TD>
                    <SeverityCounts counts={s.counts} empty="No findings" />
                  </TD>
                  <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(s.resourceCount)}</TD>
                  <TD className="text-xs text-zinc-400">{FAIL_ON_LABELS[s.failOn]}</TD>
                  <TD className="text-xs text-zinc-400">
                    <RelativeTime value={s.createdAt} />
                    {s.createdBy && <div className="truncate text-[11px] text-zinc-600">{s.createdBy}</div>}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </Card>
      ) : (
        <EmptyState
          icon={<ScanSearch />}
          title="No IaC scans yet"
          description="Paste a Terraform plan, CloudFormation template or Kubernetes manifest, or wire a scan into CI."
          action={
            canScan ? (
              <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                New scan
              </Button>
            ) : undefined
          }
        />
      )}
      <NewScanModal open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

// ------------------------------------------------------------------------------------ new scan

interface DraftFile {
  key: number;
  path: string;
  format: '' | IacFormat;
  content: string;
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

function NewScanModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const nextKey = useRef(2);
  const fileInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [failOn, setFailOn] = useState<FailOn>('high');
  const [repo, setRepo] = useState('');
  const [branch, setBranch] = useState('');
  const [files, setFiles] = useState<DraftFile[]>([{ key: 1, path: 'k8s/log-shipper.yaml', format: '', content: EXAMPLE_MANIFEST }]);
  const [active, setActive] = useState(1);
  const current = files.find((f) => f.key === active) ?? files[0]!;
  const update = (key: number, patch: Partial<DraftFile>) => setFiles((prev) => prev.map((f) => (f.key === key ? { ...f, ...patch } : f)));
  const add = (file: Omit<DraftFile, 'key'>) => {
    const key = nextKey.current++;
    setFiles((prev) => [...prev, { ...file, key }]);
    setActive(key);
  };
  const remove = (key: number) =>
    setFiles((prev) => {
      const next = prev.filter((f) => f.key !== key);
      if (key === active && next[0]) setActive(next[0].key);
      return next;
    });
  const upload = async (list: FileList | null) => {
    for (const file of Array.from(list ?? [])) {
      if (file.size > MAX_UPLOAD_BYTES) continue;
      const content = await file.text();
      // Replace the untouched example rather than scanning it alongside the upload.
      setFiles((prev) => (prev.length === 1 && prev[0]!.content === EXAMPLE_MANIFEST ? [] : prev));
      add({ path: file.name, format: '', content });
    }
  };
  const valid = files.length > 0 && files.every((f) => f.path.trim() && f.content.trim());
  const scan = useAction(
    () =>
      postureApi.createIacScan({
        name: name.trim() || undefined,
        failOn,
        files: files.map((f) => ({ path: f.path.trim(), content: f.content, ...(f.format ? { format: f.format } : {}) })),
        source: repo.trim() || branch.trim() ? { repo: repo.trim() || undefined, branch: branch.trim() || undefined } : undefined,
      }),
    {
      invalidate: [['posture', 'iac']],
      success: (r) => (r.passed ? `Scan passed with ${pluralize(r.findingCount, 'finding')}` : `Scan failed with ${pluralize(r.findingCount, 'finding')}`),
      onSuccess: (r) => {
        onClose();
        navigate(`${BASE}/iac/${r.id}`);
      },
    },
  );
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      icon={<ScanSearch />}
      title="New IaC scan"
      description="Terraform needs a JSON plan (terraform show -json plan.out); HCL source cannot be evaluated without one."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={scan.isPending} disabled={!valid} onClick={() => scan.mutate()}>
            Scan {pluralize(files.length, 'file')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" hint="Defaults to the file names.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="payments-infra PR #214" maxLength={200} />
          </Field>
          <Field label="Fail the scan on">
            <Select value={failOn} onChange={(e) => setFailOn(e.target.value as FailOn)} options={FAIL_ON_OPTIONS} />
          </Field>
          <Field label="Repository">
            <Input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="acme/payments-infra" maxLength={300} />
          </Field>
          <Field label="Branch">
            <Input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" maxLength={300} />
          </Field>
        </div>
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            {files.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setActive(f.key)}
                className={clsx(
                  'inline-flex max-w-[14rem] items-center gap-1.5 rounded-md border px-2 py-1 text-xs',
                  f.key === current.key ? 'border-indigo-500/50 bg-indigo-500/10 text-zinc-100' : 'border-zinc-800 text-zinc-400 hover:text-zinc-200',
                )}
              >
                <FileCode2 className="size-3.5 shrink-0" />
                <span className="truncate">{f.path || 'untitled'}</span>
              </button>
            ))}
            <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => add({ path: `file-${nextKey.current}.yaml`, format: '', content: '' })}>
              Add file
            </Button>
            <Button size="xs" variant="ghost" icon={<Upload />} onClick={() => fileInput.current?.click()}>
              Upload
            </Button>
            <input
              ref={fileInput}
              type="file"
              multiple
              accept=".json,.yaml,.yml,.template"
              className="hidden"
              onChange={(e) => {
                void upload(e.target.files);
                e.target.value = '';
              }}
            />
          </div>
          {current ? (
            <div className="flex flex-col gap-2">
              <div className="flex gap-2">
                <Input value={current.path} onChange={(e) => update(current.key, { path: e.target.value })} placeholder="path/in/repo.yaml" className="flex-1" mono />
                <Select
                  value={current.format}
                  onChange={(e) => update(current.key, { format: e.target.value as DraftFile['format'] })}
                  options={[{ value: '', label: 'Detect format' }, ...IAC_FORMATS.map((f) => ({ value: f, label: IAC_FORMAT_LABELS[f] }))]}
                  className="w-48"
                />
                {files.length > 1 && <Button variant="ghost" icon={<Trash2 />} aria-label="Remove file" onClick={() => remove(current.key)} />}
              </div>
              <Textarea value={current.content} onChange={(e) => update(current.key, { content: e.target.value })} rows={16} mono spellCheck={false} placeholder="Paste a plan, template or manifest…" />
            </div>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

// -------------------------------------------------------------------------------------- detail

export function IacScanView() {
  const { id } = useParams();
  const scan = useIacScan(id);
  useDocumentTitle(scan.data ? `${scan.data.name} · IaC scan` : 'IaC scan');
  return <QueryState query={scan}>{(s) => <ScanDetail scan={s} />}</QueryState>;
}

function ScanDetail({ scan }: { scan: IacScanDetail }) {
  return (
    <>
      <PageHeader
        back={{ to: `${BASE}/iac`, label: 'IaC scans' }}
        icon={<ScanSearch />}
        title={scan.name}
        meta={
          <span className="inline-flex flex-wrap items-center gap-2">
            <ResultBadge scan={scan} />
            <span>{scan.formats.map((f) => IAC_FORMAT_LABELS[f]).join(', ') || 'Unrecognized input'}</span>
            <span>·</span>
            <span>{formatDateTime(scan.createdAt)}</span>
          </span>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Result" value={scan.passed ? 'Passed' : 'Failed'} sub={`Exit code ${scan.exitCode} · fails on ${FAIL_ON_LABELS[scan.failOn]}`} tone={scan.passed ? 'emerald' : 'rose'} />
        <Stat label="Findings" value={formatNumber(scan.findingCount)} sub={<SeverityCounts counts={scan.counts} empty="None" />} />
        <Stat label="Resources" value={formatNumber(scan.resourceCount)} sub={`${pluralize(scan.resources.filter((r) => !r.resourceType).length, 'type')} without checks`} />
        <Stat label="Passed checks" value={formatNumber(scan.passedChecks)} sub="Rule evaluations that passed" />
      </div>
      {scan.errors.length > 0 && (
        <Card className="mb-4 border-amber-500/30 bg-amber-500/5 p-4">
          <div className="mb-1.5 flex items-center gap-2 text-[13px] font-medium text-amber-200">
            <TriangleAlert className="size-4" /> {pluralize(scan.errors.length, 'file problem')}
          </div>
          <ul className="list-disc space-y-1 pl-5 text-xs text-amber-100/80">
            {scan.errors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        </Card>
      )}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,8fr)_minmax(0,4fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Findings" description="Each failing check, where it is declared, and how to fix it before it ships." bodyClassName="">
            <IacFindings findings={scan.findings} />
          </SectionCard>
          <SectionCard title="Resources" bodyClassName="">
            {scan.resources.length ? (
              <Table className="[&>table]:table-fixed">
                <THead>
                  <TH>Address</TH>
                  <TH className="w-[28%]">Type</TH>
                  <TH className="w-[24%]">Location</TH>
                  <TH className="w-24 text-right">Findings</TH>
                </THead>
                <tbody>
                  {scan.resources.map((r) => (
                    <TR key={`${r.file}:${r.address}`}>
                      <TD className="truncate font-mono text-xs text-zinc-200" title={r.address}>
                        {r.address}
                      </TD>
                      <TD className="truncate text-xs text-zinc-400">
                        {r.resourceType ? resourceTypeLabel(r.resourceType) : (
                          <span className="text-zinc-600" title="No rules cover this resource type yet">
                            {r.type} · not checked
                          </span>
                        )}
                      </TD>
                      <TD className="truncate font-mono text-[11px] text-zinc-500" title={`${r.file}${r.line !== null ? `:${r.line}` : ''}`}>
                        {r.file}
                        {r.line !== null && `:${r.line}`}
                      </TD>
                      <TD className={clsx('tabular text-right text-xs', r.findings ? 'text-rose-300' : 'text-zinc-500')}>{r.findings}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <EmptyState compact title="No resources" description="Nothing in the uploaded files could be read as infrastructure." />
            )}
          </SectionCard>
        </div>
        <SectionCard title="Details" className="h-fit">
          <DescriptionList
            items={[
              ['Source', <SourceLine key="s" source={scan.source} className="text-zinc-200" wrap />],
              scan.source.commit && ['Commit', <span key="c" className="font-mono text-xs break-all">{scan.source.commit}</span>],
              scan.source.pullRequest && ['Pull request', scan.source.pullRequest],
              scan.source.url && [
                'Link',
                <a key="u" href={scan.source.url} target="_blank" rel="noreferrer" className="break-all text-indigo-300 hover:underline">
                  {scan.source.url}
                </a>,
              ],
              scan.source.ci && ['CI', <span key="ci" className="break-all">{scan.source.ci}</span>],
              ['Fails on', FAIL_ON_LABELS[scan.failOn]],
              ['Scanned by', scan.createdBy ?? 'API key'],
              ['Scanned', formatDateTime(scan.createdAt)],
            ]}
          />
        </SectionCard>
      </div>
    </>
  );
}

function IacFindings({ findings }: { findings: IacFinding[] }) {
  const [open, setOpen] = useState<Set<number>>(() => new Set(findings.length ? [0] : []));
  if (!findings.length) return <EmptyState compact icon={<CircleCheck />} title="No findings" description="Every check passed for the resources in this scan." />;
  const toggle = (i: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  return (
    <Table className="[&>table]:table-fixed">
      <THead>
        <TH className="w-11" />
        <TH className="w-[104px]">Severity</TH>
        <TH>Check</TH>
        <TH className="w-[24%]">Resource</TH>
        <TH className="w-[20%]">Location</TH>
      </THead>
      <tbody>
        {findings.map((f, i) => {
          const expanded = open.has(i);
          return (
            <Fragment key={`${f.ruleId}:${f.file}:${f.address}`}>
              <TR onClick={() => toggle(i)} selected={expanded}>
                <TD className="text-zinc-500">{expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</TD>
                <TD>
                  <SeverityBadge severity={f.severity} />
                </TD>
                <TD>
                  <div className="truncate text-[13px] text-zinc-100" title={f.title}>
                    {f.title}
                  </div>
                  {f.message && (
                    <div className="truncate text-[11px] text-zinc-500" title={f.message}>
                      {f.message}
                    </div>
                  )}
                </TD>
                <TD className="truncate font-mono text-xs text-zinc-300" title={f.address}>
                  {f.address}
                </TD>
                <TD className="truncate font-mono text-[11px] text-zinc-500" title={`${f.file}${f.line !== null ? `:${f.line}` : ''}`}>
                  {f.file}
                  {f.line !== null && `:${f.line}`}
                </TD>
              </TR>
              {expanded && (
                <tr>
                  <td colSpan={5} className="border-b border-zinc-800/70 bg-zinc-950/40 px-4 py-3">
                    <div className="grid gap-4 lg:grid-cols-2">
                      <div className="flex min-w-0 flex-col gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                          <ProviderBadge provider={f.provider} />
                          <span>{resourceTypeLabel(f.resourceType)}</span>
                          <span>·</span>
                          <Link to={`${BASE}/rules/${encodeURIComponent(f.ruleId)}`} className="font-mono text-indigo-300 hover:underline">
                            {f.ruleId}
                          </Link>
                          {f.frameworks.map((fw) => (
                            <Badge key={fw} tone="slate">
                              {frameworkShort(fw)}
                            </Badge>
                          ))}
                        </div>
                        <EvidenceTable evidence={f.evidence} />
                      </div>
                      <RemediationPanel remediation={f.remediation} />
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}
