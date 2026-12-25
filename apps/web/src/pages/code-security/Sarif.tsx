import type { CodeScanSubmitResult } from '@shared/codesec';
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { CircleCheck, CircleX, Download, FileUp, TriangleAlert, Upload } from 'lucide-react';
import { useId, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { Link } from 'react-router';
import { CodeBlock, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, Select } from '../../components/form';
import { Button, buttonClass } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatBytes, formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { sarifExportUrl, uploadSarif, useCodeRepos } from './api';
import { CodeSecHeader, SeverityCounts, useParam, WRAP_AT_SPACES } from './util';

const MAX_BYTES = 24 * 1024 * 1024;

export default function Sarif() {
  useDocumentTitle('SARIF · Code security');
  const canUpload = useCan('responder');
  return (
    <>
      <CodeSecHeader tab="sarif" />
      <p className="-mt-2 mb-4 max-w-3xl text-[13px] text-zinc-500">
        Opsvorn reads and writes SARIF 2.1.0, the exchange format most analyzers support. Imported results join the same findings, triage, SLAs, gates and paging as Opsvorn&apos;s
        own scanner, one scan per tool. Re-importing the same tool on the same branch closes findings that are no longer reported.
      </p>
      <div className="grid items-start gap-4 xl:grid-cols-2">
        {canUpload ? (
          <ImportCard />
        ) : (
          <SectionCard title="Import" icon={<Upload />} bodyClassName="p-4 text-[13px] text-zinc-500">
            Importing SARIF needs the responder role.
          </SectionCard>
        )}
        <ExportCard />
      </div>
    </>
  );
}

function ImportCard() {
  const qc = useQueryClient();
  const repos = useCodeRepos();
  const inputId = useId();
  const listId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [drag, setDrag] = useState(false);
  const [meta, setMeta] = useState({ repo: '', branch: '', commit: '', pr: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CodeScanSubmitResult | null>(null);
  const pick = (f: File | undefined | null) => {
    setResult(null);
    setError(null);
    if (!f) return;
    if (f.size > MAX_BYTES) {
      setError(`${f.name} is ${formatBytes(f.size)}; the limit is ${formatBytes(MAX_BYTES)}. Compress it with gzip or split it by tool.`);
      return;
    }
    setFile(f);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrag(false);
    pick(e.dataTransfer.files?.[0]);
  };
  const prOk = !meta.pr || /^\d{1,9}$/.test(meta.pr.trim());
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file || !meta.repo.trim() || !prOk) return;
    setBusy(true);
    setError(null);
    try {
      const res = await uploadSarif(file, {
        repo: meta.repo.trim(),
        branch: meta.branch.trim() || undefined,
        commit: meta.commit.trim() || undefined,
        pr: meta.pr.trim() ? Number(meta.pr.trim()) : undefined,
      });
      setResult(res);
      const total = res.scans.reduce((n, s) => n + (s.counts.total ?? 0), 0);
      toast.success(`Imported ${formatNumber(total)} result${total === 1 ? '' : 's'} from ${res.scans.map((s) => s.tool).join(', ') || 'SARIF'}`);
      void qc.invalidateQueries({ queryKey: ['codesec'] });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SectionCard title="Import" icon={<Upload />} description="Upload a .sarif or .json file, optionally gzipped." bodyClassName="p-4">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <label
          htmlFor={inputId}
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={onDrop}
          className={clsx(
            'flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-7 text-center transition-colors',
            drag ? 'border-accent-400 bg-accent-500/[0.06]' : 'border-zinc-700 hover:border-zinc-500 hover:bg-zinc-800/20',
          )}
        >
          <FileUp className="size-6 text-zinc-500" />
          {file ? (
            <span className="text-[13px] text-zinc-200">
              {file.name} <span className="text-zinc-500">· {formatBytes(file.size)}</span>
            </span>
          ) : (
            <span className="text-[13px] text-zinc-400">Drop a SARIF file here or click to choose one</span>
          )}
          <input
            ref={fileRef}
            id={inputId}
            type="file"
            accept=".sarif,.json,.gz,application/json,application/sarif+json,application/gzip"
            className="sr-only"
            onChange={(e) => pick(e.target.files?.[0])}
          />
        </label>
        <FormGrid cols={2}>
          <Field label="Repository" required htmlFor="sarif-repo" hint="Created on first import, like acme/checkout.">
            <Input id="sarif-repo" list={listId} value={meta.repo} onChange={(e) => setMeta({ ...meta, repo: e.target.value })} placeholder="acme/checkout" required />
            <datalist id={listId}>
              {(repos.data ?? []).map((r) => (
                <option key={r.id} value={r.name} />
              ))}
            </datalist>
          </Field>
          <Field label="Branch" htmlFor="sarif-branch" hint="Defaults to the repository's default branch.">
            <Input id="sarif-branch" mono value={meta.branch} onChange={(e) => setMeta({ ...meta, branch: e.target.value })} placeholder="main" />
          </Field>
          <Field label="Commit" htmlFor="sarif-commit">
            <Input id="sarif-commit" mono value={meta.commit} onChange={(e) => setMeta({ ...meta, commit: e.target.value })} placeholder="Full SHA" />
          </Field>
          <Field label="Pull request" htmlFor="sarif-pr" error={prOk ? undefined : 'Use the pull request number'} hint="Gates the PR on new findings.">
            <Input id="sarif-pr" inputMode="numeric" value={meta.pr} onChange={(e) => setMeta({ ...meta, pr: e.target.value })} placeholder="482" />
          </Field>
        </FormGrid>
        {error && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2.5 text-[13px] text-rose-200">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" />
            <span className="whitespace-pre-wrap">{error}</span>
          </div>
        )}
        <div className="flex items-center justify-end gap-2">
          {file && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setFile(null);
                setResult(null);
                if (fileRef.current) fileRef.current.value = '';
              }}
            >
              Clear
            </Button>
          )}
          <Button type="submit" variant="primary" icon={<Upload />} loading={busy} disabled={!file || !meta.repo.trim() || !prOk}>
            Import
          </Button>
        </div>
      </form>
      {result && <ImportResult result={result} />}
    </SectionCard>
  );
}

function ImportResult({ result }: { result: CodeScanSubmitResult }) {
  const gate = result.gate;
  return (
    <div className="mt-4 space-y-3 border-t border-zinc-800/80 pt-4">
      <Table>
        <THead>
          <TH>Tool</TH>
          <TH>Results</TH>
          <TH>New</TH>
          <TH>Fixed</TH>
        </THead>
        <tbody>
          {result.scans.map((s) => (
            <TR key={s.id}>
              <TD>
                <Link to={`/code-security/scans/${s.id}`} className="font-medium text-zinc-100 hover:text-accent-200">
                  {s.tool}
                </Link>
                <div className="text-[11px] text-zinc-500">
                  {s.repo} · {s.branch}
                  {s.stats.skipped ? ` · ${formatNumber(s.stats.skipped)} skipped` : ''}
                </div>
              </TD>
              <TD>
                <div className="tabular">{formatNumber(s.counts.total ?? 0)}</div>
                {s.counts.bySeverity && <SeverityCounts counts={s.counts.bySeverity} className="text-[11px]" />}
              </TD>
              <TD className="tabular text-rose-300">{s.counts.new ?? 0}</TD>
              <TD className="tabular text-emerald-300">{s.counts.fixed ?? 0}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {gate && gate.status !== 'pending' && (
        <div
          className={clsx(
            'flex items-start gap-2 rounded-lg border px-3 py-2.5 text-[13px]',
            gate.status === 'passed' ? 'border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-200' : 'border-rose-500/25 bg-rose-500/[0.06] text-rose-200',
          )}
        >
          {gate.status === 'passed' ? <CircleCheck className="mt-0.5 size-4 shrink-0" /> : <CircleX className="mt-0.5 size-4 shrink-0" />}
          <div>
            <div className="font-medium">Gate {gate.status}</div>
            <div className="text-xs opacity-80">{gate.summary}</div>
          </div>
        </div>
      )}
    </div>
  );
}

function ExportCard() {
  const repos = useCodeRepos();
  const [repoId, setRepoId] = useParam('repo');
  const [state, setState] = useParam('state', 'active');
  const repo = repos.data?.find((r) => r.id === repoId);
  const href = sarifExportUrl({ repo: repoId || undefined, state: state === 'active' ? undefined : state });
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const curl = `curl -fsS -H "Authorization: Bearer $OPSVORN_API_KEY" \\\n  -o ${repo ? repo.name.replace(/[^\w.-]+/g, '-') : 'opsvorn'}.sarif \\\n  "${origin}${href}"`;
  return (
    <SectionCard title="Export" icon={<Download />} description="Findings as SARIF 2.1.0 with fingerprints, code flows and fixes." bodyClassName="space-y-4 p-4">
      <FormGrid cols={2}>
        <Field label="Repository" htmlFor="sarif-export-repo">
          <Select
            id="sarif-export-repo"
            placeholder="All repositories"
            value={repoId}
            onChange={(e) => setRepoId(e.target.value || null)}
            options={(repos.data ?? []).map((r) => ({ value: r.id, label: r.name }))}
          />
        </Field>
        <Field label="Findings" htmlFor="sarif-export-state">
          <Select
            id="sarif-export-state"
            value={state}
            onChange={(e) => setState(e.target.value)}
            options={[
              { value: 'active', label: 'Open findings' },
              { value: 'all', label: 'Every state' },
            ]}
          />
        </Field>
      </FormGrid>
      <div className="flex flex-wrap items-center gap-2">
        <a href={href} download className={buttonClass('primary', 'md')}>
          <Download className="size-4" />
          Download SARIF
        </a>
        <span className="text-xs text-zinc-500">Ignored findings carry SARIF suppressions, so they stay closed in other tools.</span>
      </div>
      <CodeBlock code={curl} label="From CI or a script" wrap className={WRAP_AT_SPACES} />
      <p className="text-xs leading-relaxed text-zinc-500">
        The export uploads to code scanning services that accept SARIF, such as GitHub code scanning, so one triage decision in Opsvorn follows the finding there. The other
        filters of the findings page work too, for example <code>severity=critical,high</code>, <code>kind=secret</code> or <code>branch=release</code>.
      </p>
    </SectionCard>
  );
}
