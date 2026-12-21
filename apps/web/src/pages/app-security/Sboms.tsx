import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { CheckCircle2, FileBox, MoreHorizontal, Package, RefreshCw, Trash2, TriangleAlert, Upload } from 'lucide-react';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { CodeBlock, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, SearchInput, SegmentedControl, Select, Textarea } from '../../components/form';
import { Drawer, Menu, Modal } from '../../components/overlay';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { formatNumber, pluralize } from '../../lib/format';
import { appsecApi, useSbom, useSboms, type AppsecSbom, type SbomIngestResult } from './api';
import { useAppsecServiceNames } from './Findings';
import { AppsecNav, ciSnippet, FileDrop, Pager, usePage, useParam } from './util';

const LIMIT = 50;
const MAX_MANIFEST_BYTES = 25 * 1024 * 1024;

/** Mirrors the server's manifest parsers (security/appsec/parsers.ts). */
const MANIFEST_FORMATS: Array<{ value: string; label: string }> = [
  { value: 'cyclonedx-json', label: 'CycloneDX (JSON)' },
  { value: 'cyclonedx-xml', label: 'CycloneDX (XML)' },
  { value: 'spdx-json', label: 'SPDX (JSON)' },
  { value: 'spdx-tag', label: 'SPDX (tag-value)' },
  { value: 'package-lock', label: 'npm package-lock.json' },
  { value: 'pnpm-lock', label: 'pnpm-lock.yaml' },
  { value: 'yarn-lock', label: 'yarn.lock' },
  { value: 'requirements', label: 'pip requirements.txt' },
  { value: 'pipfile-lock', label: 'Pipfile.lock' },
  { value: 'poetry-lock', label: 'poetry.lock' },
  { value: 'cargo-lock', label: 'Cargo.lock' },
  { value: 'go-sum', label: 'go.sum' },
  { value: 'go-mod', label: 'go.mod' },
  { value: 'gemfile-lock', label: 'Gemfile.lock' },
  { value: 'composer-lock', label: 'composer.lock' },
  { value: 'gradle-lock', label: 'gradle.lockfile' },
  { value: 'nuget-lock', label: 'NuGet packages.lock.json' },
];

const SOURCE_LABEL: Record<string, string> = { ci: 'CI', api: 'API', ui: 'Upload', demo: 'Demo' };

export default function Sboms() {
  useDocumentTitle('SBOMs');
  const canWrite = useCan('responder');
  const [upload, setUpload] = useParam('upload');
  const [scope, setScope] = useParam('scope', 'current');
  const [service, setService] = useParam('service');
  const [view, setView] = useParam('sbom');
  const [offset, setOffset] = usePage(LIMIT);
  const services = useAppsecServiceNames();
  const list = useSboms({ service: service || undefined, current: scope === 'current' ? 'true' : undefined, limit: LIMIT, offset });

  return (
    <div>
      <PageHeader
        title="SBOMs & lockfiles"
        icon={<FileBox />}
        description="Software bills of materials and lockfiles per service. The latest upload of each manifest is the service's current inventory; it is matched against OSV and the license policy."
        actions={
          canWrite && (
            <Button variant="primary" icon={<Upload />} onClick={() => setUpload('1')}>
              Upload SBOM
            </Button>
          )
        }
      />
      <AppsecNav />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_28rem]">
        <div className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <SegmentedControl
              size="sm"
              value={scope as 'current' | 'all'}
              onChange={(v) => setScope(v)}
              options={[
                { value: 'current', label: 'Current' },
                { value: 'all', label: 'All uploads' },
              ]}
            />
            <Select className="w-44" inputSize="sm" aria-label="Service" value={service} onChange={(e) => setService(e.target.value)} placeholder="All services" options={services.map((s) => ({ value: s, label: s }))} />
          </div>
          <QueryState query={list}>
            {(data) =>
              data.sboms.length === 0 ? (
                <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40">
                  <EmptyState
                    icon={<FileBox />}
                    title="No SBOMs uploaded yet"
                    description="Upload a CycloneDX or SPDX SBOM, or a lockfile (package-lock.json, pnpm-lock.yaml, requirements.txt, go.sum, Cargo.lock…). Opsvorn matches every package against OSV."
                    action={
                      canWrite && (
                        <Button variant="primary" size="sm" icon={<Upload />} onClick={() => setUpload('1')}>
                          Upload SBOM
                        </Button>
                      )
                    }
                  />
                </div>
              ) : (
                <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40">
                  <SbomTable sboms={data.sboms} canWrite={canWrite} onView={setView} selected={view} />
                  <Pager offset={offset} limit={LIMIT} total={data.total} onOffset={setOffset} />
                </div>
              )
            }
          </QueryState>
        </div>
        <SectionCard title="Upload from CI" icon={<Upload />} description="Post the raw file after every build; the newest upload replaces the service's inventory for that manifest.">
          {/* Wrap at spaces; only the long URL breaks mid-token. */}
          <CodeBlock code={ciSnippet(service || 'checkout', 'bom.json')} wrap className="[&_pre]:[overflow-wrap:anywhere] [&_pre]:[word-break:normal]" />
          <p className="mt-3 text-xs leading-relaxed text-zinc-500">
            Create a responder API key on your{' '}
            <Link to="/profile?tab=api-keys" className="text-accent-300 hover:text-accent-200">
              profile
            </Link>
            . The format is detected from the filename and content; pass <span className="font-mono text-zinc-400">&amp;format=</span> to force one. Lockfiles (pnpm-lock.yaml, go.sum, requirements.txt…) work as well as SBOMs.
          </p>
        </SectionCard>
      </div>
      <PackagesDrawer id={view || null} onClose={() => setView(null)} />
      <UploadModal key={service} open={upload === '1' && canWrite} onClose={() => setUpload(null)} services={services} defaultService={service} />
    </div>
  );
}

function SbomTable({ sboms, canWrite, onView, selected }: { sboms: AppsecSbom[]; canWrite: boolean; onView: (id: string) => void; selected: string }) {
  const rescan = useAction((service: string) => appsecApi.rescan(service), {
    invalidate: ['appsec'],
    success: (r, service) => `Rescanned ${service}: ${pluralize(r.findings.opened, 'new finding')}, ${r.findings.fixed} fixed`,
  });
  const remove = useAction((id: string) => appsecApi.deleteSbom(id), { invalidate: ['appsec'], success: 'SBOM deleted' });
  return (
    <Table>
      <THead>
        <TH>Service</TH>
        <TH>Manifest</TH>
        <TH className="text-right">Packages</TH>
        <TH>Source</TH>
        <TH>Uploaded</TH>
        <TH className="w-10" />
      </THead>
      <tbody>
        {sboms.map((s) => (
          <TR key={s.id} onClick={() => onView(s.id)} selected={selected === s.id}>
            <TD className="text-[13px] text-zinc-100">{s.service}</TD>
            <TD className="max-w-80">
              <div className="flex items-center gap-2">
                <span className="truncate font-mono text-xs text-zinc-200">{s.manifest}</span>
                {!s.current && <Badge tone="slate">Superseded</Badge>}
                {s.warnings.length > 0 && (
                  <Badge tone="amber" icon={<TriangleAlert />} title={s.warnings.join('\n')}>
                    {s.warnings.length}
                  </Badge>
                )}
              </div>
              <div className="text-[11px] text-zinc-500">
                {s.formatLabel}
                {s.version ? ` ${s.version}` : ''}
              </div>
            </TD>
            <TD className="tabular text-right text-xs text-zinc-300">
              {formatNumber(s.packages)}
              <div className="text-[11px] text-zinc-500">{formatNumber(s.direct)} direct</div>
            </TD>
            <TD>
              <Badge tone={s.source === 'ci' ? 'accent' : 'neutral'}>{SOURCE_LABEL[s.source] ?? s.source}</Badge>
            </TD>
            <TD className="text-xs text-zinc-400">
              <RelativeTime value={s.createdAt} />
              {s.createdBy && <div className="text-[11px] text-zinc-500">{s.createdBy}</div>}
            </TD>
            <TD onClick={(e) => e.stopPropagation()}>
              <Menu
                trigger={({ toggle }) => (
                  <IconButton label="Actions" size="sm" onClick={toggle}>
                    <MoreHorizontal />
                  </IconButton>
                )}
                items={[
                  { label: 'View packages', icon: <Package />, onClick: () => onView(s.id) },
                  { label: `Rescan ${s.service}`, icon: <RefreshCw />, onClick: () => rescan.mutate(s.service), disabled: !canWrite },
                  'divider',
                  {
                    label: 'Delete',
                    icon: <Trash2 />,
                    danger: true,
                    disabled: !canWrite,
                    onClick: async () => {
                      const ok = await confirmDialog({
                        title: `Delete ${s.manifest}?`,
                        message: s.current
                          ? `This is the current ${s.manifest} for ${s.service}. Its packages leave the inventory and findings that only it explains are marked fixed.`
                          : 'This upload was superseded; deleting it does not change the inventory.',
                        confirmLabel: 'Delete',
                        danger: true,
                      });
                      if (ok) remove.mutate(s.id);
                    },
                  },
                ]}
              />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function PackagesDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const q = useSbom(id);
  const [search, setSearch] = useState('');
  const packages = useMemo(() => {
    const all = q.data?.packages ?? [];
    const s = search.trim().toLowerCase();
    return s ? all.filter((p) => p.name.toLowerCase().includes(s) || p.license.toLowerCase().includes(s)) : all;
  }, [q.data, search]);
  const sbom = q.data?.sbom;
  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      size="lg"
      title={sbom ? `${sbom.service} · ${sbom.manifest}` : 'SBOM'}
      description={sbom ? `${sbom.formatLabel} · ${pluralize(sbom.packages, 'package')} · uploaded ${new Date(sbom.createdAt).toLocaleString()}` : undefined}
    >
      <QueryState query={q}>
        {(data) => (
          <div className="space-y-3">
            {data.sbom.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-200">
                <div className="mb-1 font-medium">Parser warnings</div>
                <ul className="list-disc space-y-0.5 pl-4 text-amber-200/80">
                  {data.sbom.warnings.slice(0, 10).map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
            <SearchInput value={search} onChange={setSearch} placeholder="Filter packages or licenses…" />
            <div className="overflow-hidden rounded-lg border border-zinc-800">
              <Table>
                <THead>
                  <TH>Package</TH>
                  <TH>Version</TH>
                  <TH>License</TH>
                  <TH>Type</TH>
                </THead>
                <tbody>
                  {packages.slice(0, 500).map((p) => (
                    <TR key={`${p.ecosystem}|${p.name}|${p.version}`}>
                      <TD>
                        <span className="font-mono text-xs text-zinc-100">{p.name}</span>
                        <div className="text-[11px] text-zinc-500">{p.ecosystem}</div>
                      </TD>
                      <TD className="font-mono text-xs text-zinc-300">{p.version}</TD>
                      <TD className="font-mono text-xs text-zinc-300">{p.license || <span className="font-sans text-zinc-600">Unknown</span>}</TD>
                      <TD className="text-xs text-zinc-400">
                        {p.direct ? 'Direct' : 'Transitive'}
                        {p.dev && <span className="text-zinc-600"> · dev</span>}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
              {packages.length > 500 && <div className="border-t border-zinc-800 px-3 py-2 text-xs text-zinc-500">Showing 500 of {formatNumber(packages.length)}; filter to narrow down.</div>}
              {packages.length === 0 && <div className="px-3 py-6 text-center text-xs text-zinc-500">No packages match.</div>}
            </div>
          </div>
        )}
      </QueryState>
    </Drawer>
  );
}

function UploadModal({ open, onClose, services, defaultService }: { open: boolean; onClose: () => void; services: string[]; defaultService: string }) {
  const listId = useId();
  const [service, setService] = useState(defaultService);
  const [file, setFile] = useState<File | null>(null);
  const [paste, setPaste] = useState('');
  const [filename, setFilename] = useState('');
  const [format, setFormat] = useState('');
  const [result, setResult] = useState<SbomIngestResult | null>(null);
  const reset = () => {
    setFile(null);
    setPaste('');
    setFilename('');
    setFormat('');
    setResult(null);
  };
  const close = () => {
    reset();
    onClose();
  };
  const upload = useAction(
    async () => {
      const content = file ? await file.text() : paste;
      return appsecApi.uploadSbom({ service: service.trim(), filename: filename.trim() || file?.name || 'bom.json', content, format: format || undefined });
    },
    {
      invalidate: ['appsec'],
      success: (r) => `Imported ${pluralize(r.packages, 'package')} for ${r.sbom.service}`,
      onSuccess: (r) => setResult(r),
    },
  );
  const ready = service.trim() && (file || paste.trim());

  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      icon={<Upload />}
      title={result ? 'SBOM imported' : 'Upload an SBOM or lockfile'}
      description={result ? undefined : 'CycloneDX, SPDX and common lockfiles. Opsvorn parses it, resolves direct and transitive packages, and checks them against OSV and your license policy.'}
      footer={
        result ? (
          <>
            <Button variant="ghost" onClick={reset}>
              Upload another
            </Button>
            <ButtonLink variant="primary" to={`/app-security/findings?service=${encodeURIComponent(result.sbom.service)}`} onClick={close}>
              View findings
            </ButtonLink>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" icon={<Upload />} disabled={!ready} loading={upload.isPending} onClick={() => upload.mutate()}>
              Upload
            </Button>
          </>
        )
      }
    >
      {result ? (
        <IngestSummary r={result} />
      ) : (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Service" required hint="The service this manifest ships in.">
              <Input value={service} onChange={(e) => setService(e.target.value)} list={listId} placeholder="checkout" autoFocus />
              <datalist id={listId}>
                {services.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </Field>
            <Field label="Format" hint="Detected from the file name and content.">
              <Select value={format} onChange={(e) => setFormat(e.target.value)} placeholder="Detect automatically" options={MANIFEST_FORMATS} />
            </Field>
          </div>
          <FileDrop
            file={file}
            maxBytes={MAX_MANIFEST_BYTES}
            hint="bom.json, bom.xml, *.spdx.json, package-lock.json, pnpm-lock.yaml, yarn.lock, requirements.txt, poetry.lock, Pipfile.lock, Cargo.lock, go.sum, go.mod, Gemfile.lock, composer.lock, gradle.lockfile, packages.lock.json"
            onFile={(f) => {
              setFile(f);
              setFilename(f.name);
              setPaste('');
            }}
          />
          {!file && (
            <Field label="…or paste the contents">
              <Textarea mono rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={'requests==2.19.0\nflask==2.2.0'} />
            </Field>
          )}
          <Field label="File name" hint="Identifies the manifest within the service; a later upload with the same name replaces it.">
            <Input mono value={filename} onChange={(e) => setFilename(e.target.value)} placeholder={file?.name ?? 'requirements.txt'} />
          </Field>
        </div>
      )}
    </Modal>
  );
}

function IngestSummary({ r }: { r: SbomIngestResult }) {
  const rows: Array<[string, string]> = [
    ['Packages', `${formatNumber(r.packages)} (${r.added} added, ${r.removed} removed)`],
    ['New findings', `${r.findings.opened} opened${r.findings.reopened ? `, ${r.findings.reopened} reopened` : ''}`],
    ['Fixed by this upload', String(r.findings.fixed)],
    ['Open findings for the service', String(r.findings.open)],
    ['OSV', r.osv.error ? `Lookup failed: ${r.osv.error}` : `${r.osv.queried} queried, ${r.osv.cached} cached, ${pluralize(r.osv.vulns, 'advisory', 'advisories')} matched`],
  ];
  if (r.secrets) rows.push(['Secrets in the file', String(r.secrets)]);
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-[13px] text-zinc-200">
        <CheckCircle2 className="size-4 text-emerald-400" />
        <span>
          <span className="font-mono">{r.sbom.manifest}</span> for <span className="font-medium">{r.sbom.service}</span> ({r.sbom.formatLabel})
        </span>
      </div>
      <dl className="grid grid-cols-[minmax(160px,auto)_1fr] gap-x-4 gap-y-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-[13px]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-zinc-500">{k}</dt>
            <dd className="text-zinc-200">{v}</dd>
          </div>
        ))}
      </dl>
      {r.warnings.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-200">
          {r.warnings.slice(0, 6).map((w) => (
            <div key={w}>{w}</div>
          ))}
        </div>
      )}
    </div>
  );
}
