import { clsx } from 'clsx';
import { ArrowRight, CircleAlert, FileUp, GitBranch, Import as ImportIcon, Sparkles, TriangleAlert } from 'lucide-react';
import { useId, useRef, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { DEFINITION_FORMAT_LABELS, ENTITY_FIELD_LABELS, entityPath, type DefinitionImportItem, type DefinitionImportResult, type EntityField } from '@shared/catalog';
import { PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, Textarea } from '../../components/form';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { useImportDefinitions } from './api';
import { CatalogNav, KindIcon, Label } from './parts';

const MAX_BYTES = 1024 * 1024;

const EXAMPLE = `# Backstage catalog-info.yaml (several documents)
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: checkout
  title: Checkout
  description: Cart, pricing and order placement.
  tags: [typescript, revenue]
  annotations:
    github.com/project-slug: acme/checkout
    opsvorn.com/tier: critical
    opsvorn.com/runbook: https://runbooks.acme.dev/checkout
    opsvorn.com/chat: "#checkout"
  links:
    - url: https://grafana.acme.dev/d/checkout
      title: Dashboard
spec:
  type: service
  lifecycle: production
  owner: group:default/payments
  system: storefront
  dependsOn:
    - component:payments
    - resource:orders-db
  providesApis: [checkout-api]
---
apiVersion: backstage.io/v1alpha1
kind: Resource
metadata:
  name: orders-db
  description: Orders and order lines.
spec:
  type: database
  owner: group:default/payments
  system: storefront
---
apiVersion: backstage.io/v1alpha1
kind: System
metadata:
  name: storefront
  description: Everything a shopper touches.
spec:
  owner: group:default/payments
---
# Datadog Software Catalog v3
apiVersion: v3
kind: service
metadata:
  name: search
  displayName: Search
  owner: search
  description: Product search and autocomplete.
  links:
    - name: Runbook
      type: runbook
      url: https://runbooks.acme.dev/search
  contacts:
    - type: slack
      contact: "#search"
spec:
  tier: high
  lifecycle: production
  languages: [go]
  dependsOn: [service:checkout]
`;

const ACTION_STYLE: Record<DefinitionImportItem['action'], string> = {
  create: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/25',
  update: 'text-sky-300 bg-sky-500/10 ring-sky-500/25',
  unchanged: 'text-zinc-400 bg-zinc-800/60 ring-zinc-700/60',
  skipped: 'text-amber-300 bg-amber-500/10 ring-amber-500/25',
};

function changeList(fields: string[]): string {
  const text = fields.map((f) => (ENTITY_FIELD_LABELS[f as EntityField] ?? f).toLowerCase()).join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Paste or upload Backstage and Datadog entity definitions; preview the changes, then apply. */
export default function ImportDefinitions() {
  useDocumentTitle('Import definitions');
  const fid = useId();
  const canImport = useCan('responder');
  const [content, setContent] = useState('');
  const [label, setLabel] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ content: string; result: DefinitionImportResult } | null>(null);
  const [applied, setApplied] = useState<DefinitionImportResult | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const sent = useRef('');
  const run = useImportDefinitions((r) => {
    if (r.dryRun) setPreview({ content: sent.current, result: r });
    else {
      setApplied(r);
      setPreview(null);
    }
  });

  const stale = preview !== null && preview.content !== content;
  const shown = applied ?? (preview && !stale ? preview.result : null);
  const pending = preview && !stale ? preview.result.items.filter((i) => i.action === 'create' || i.action === 'update').length : 0;
  const tooBig = new Blob([content]).size > MAX_BYTES;

  const onFile = async (ev: ChangeEvent<HTMLInputElement>) => {
    const files = [...(ev.target.files ?? [])];
    ev.target.value = '';
    if (!files.length) return;
    setFileError(null);
    if (files.reduce((n, f) => n + f.size, 0) > MAX_BYTES) return setFileError('Files are larger than 1 MB in total.');
    const texts = await Promise.all(files.map((f) => f.text()));
    setContent(texts.map((t) => t.trim()).join('\n---\n'));
    setFileName(files.length === 1 ? files[0].name : `${files.length} files`);
    if (!label.trim()) setLabel(files.length === 1 ? files[0].name : '');
    setApplied(null);
  };

  const edit = (v: string) => {
    setContent(v);
    setApplied(null);
  };

  return (
    <>
      <PageHeader
        icon={<ImportIcon />}
        title="Import definitions"
        description="Bring entities in from Backstage catalog-info.yaml or Datadog entity definitions (v3 and v2.x), as YAML or JSON. Nothing changes until you apply."
      />
      <CatalogNav />

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-5">
          <Card className="p-4">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <Label>Definitions</Label>
              {fileName && <span className="rounded bg-zinc-800 px-1.5 py-px font-mono text-[11px] text-zinc-400">{fileName}</span>}
              <span className="flex-1" />
              <input ref={fileInput} type="file" accept=".yaml,.yml,.json,text/yaml,application/json" multiple className="hidden" onChange={onFile} />
              <Button size="sm" variant="ghost" icon={<FileUp />} onClick={() => fileInput.current?.click()}>
                Upload files
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={<Sparkles />}
                onClick={() => {
                  edit(EXAMPLE);
                  setFileName(null);
                  if (!label.trim()) setLabel('Example');
                }}
              >
                Load example
              </Button>
            </div>
            <Textarea
              aria-label="Definitions"
              value={content}
              onChange={(ev) => edit(ev.target.value)}
              rows={20}
              spellCheck={false}
              mono
              className="text-xs leading-relaxed"
              placeholder={'apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: checkout\nspec:\n  owner: payments\n---\n…'}
            />
            {(fileError || tooBig) && <p className="mt-2 text-xs text-rose-300">{fileError ?? 'Definitions are limited to 1 MB per import.'}</p>}
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <Field label="Source label" hint="Shown on imported entities, e.g. the repo or file it came from." htmlFor={`${fid}-label`} className="min-w-[240px] flex-1">
                <Input id={`${fid}-label`} value={label} onChange={(ev) => setLabel(ev.target.value)} maxLength={200} placeholder="acme/platform catalog-info.yaml" />
              </Field>
              <div className="flex gap-2 pb-[22px]">
                <Button
                  disabled={!canImport || !content.trim() || tooBig}
                  loading={run.isPending && run.variables?.dryRun}
                  onClick={() => {
                    setApplied(null);
                    sent.current = content;
                    run.mutate({ content, dryRun: true, label: label.trim() || undefined });
                  }}
                >
                  Preview
                </Button>
                <Button
                  variant="primary"
                  disabled={!canImport || !preview || stale || pending === 0 || tooBig}
                  loading={run.isPending && run.variables?.dryRun === false}
                  onClick={() => run.mutate({ content, dryRun: false, label: label.trim() || undefined })}
                >
                  {pending ? `Apply ${pending} ${pending === 1 ? 'change' : 'changes'}` : 'Apply'}
                </Button>
              </div>
            </div>
            {!canImport && <p className="text-xs text-zinc-500">Importing needs the responder role.</p>}
            {stale && <p className="text-xs text-amber-300">The definitions changed since the preview. Preview again before applying.</p>}
          </Card>

          {shown && <ImportResult result={shown} />}
        </div>

        <div className="flex flex-col gap-4">
          <SectionCard title="What gets imported">
            <ul className="flex flex-col gap-2 text-[13px] text-zinc-400">
              <li>
                <span className="text-zinc-200">Backstage</span> Component, System, API, Resource and Group. Users, domains, locations and templates are skipped.
              </li>
              <li>
                <span className="text-zinc-200">Datadog v3</span> service, frontend, datastore, queue, system, api and team. <span className="text-zinc-200">v2.x</span> service definitions too.
              </li>
              <li>
                Owners, tiers, lifecycle, links, contacts, tags, <span className="font-mono text-xs">dependsOn</span>, provided and consumed APIs and system membership.
              </li>
              <li>
                On-call comes from the <span className="font-mono text-xs">opsvorn.com/oncall-service</span> annotation or <span className="font-mono text-xs">extensions.opsvorn/oncall-service</span>.
              </li>
            </ul>
          </SectionCard>
          <SectionCard title="Keep it in git" icon={<GitBranch />}>
            <p className="text-[13px] text-zinc-400">One-off imports are edited in Opsvorn afterwards. To keep definitions as code, sync a repository instead; Opsvorn re-reads it on a schedule and flags edits that disagree.</p>
            <ButtonLink to="/catalog/git" size="sm" variant="secondary" className="mt-3" icon={<ArrowRight />}>
              Git sources
            </ButtonLink>
          </SectionCard>
          <SectionCard title="Export">
            <p className="text-[13px] text-zinc-400">
              Every entity page has a Definition tab with Backstage and Datadog YAML you can commit, and the catalog list exports CSV.
            </p>
          </SectionCard>
        </div>
      </div>
    </>
  );
}

function ImportResult({ result }: { result: DefinitionImportResult }) {
  const counts = { create: 0, update: 0, unchanged: 0, skipped: 0 };
  for (const i of result.items) counts[i.action]++;
  const done = !result.dryRun;
  return (
    <SectionCard
      title={done ? 'Imported' : 'Preview'}
      description={done ? 'These changes are now in the catalog.' : 'Nothing has changed yet. Apply to write these entities.'}
      bodyClassName="p-0"
      actions={
        <div className="flex flex-wrap gap-1.5">
          {(Object.keys(counts) as (keyof typeof counts)[])
            .filter((k) => counts[k])
            .map((k) => (
              <span key={k} className={clsx('rounded-md px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset', ACTION_STYLE[k])}>
                {counts[k]} {done ? { create: 'created', update: 'updated', unchanged: 'unchanged', skipped: 'skipped' }[k] : k === 'create' ? 'new' : k === 'update' ? 'to update' : k}
              </span>
            ))}
        </div>
      }
    >
      {(result.errors.length > 0 || result.warnings.length > 0) && (
        <div className="flex flex-col gap-1 border-b border-zinc-800/80 px-4 py-3 text-xs">
          {result.errors.map((e, i) => (
            <p key={`e${i}`} className="flex items-start gap-1.5 text-rose-300">
              <CircleAlert className="mt-px size-3.5 shrink-0" />
              {e}
            </p>
          ))}
          {result.warnings.map((w, i) => (
            <p key={`w${i}`} className="flex items-start gap-1.5 text-amber-300">
              <TriangleAlert className="mt-px size-3.5 shrink-0" />
              {w}
            </p>
          ))}
        </div>
      )}
      {result.items.length === 0 ? (
        <p className="px-4 py-4 text-[13px] text-zinc-500">No entities found. Check that each document has an apiVersion, kind and metadata.name.</p>
      ) : (
        <Table>
          <THead>
            <TH>Entity</TH>
            <TH>Format</TH>
            <TH>Change</TH>
            <TH>Details</TH>
          </THead>
          <tbody>
            {result.items.map((i, n) => {
              const linkable = done ? i.action !== 'skipped' : i.action === 'update' || i.action === 'unchanged';
              return (
                <TR key={`${i.ref}-${n}`}>
                  <TD>
                    {linkable ? (
                      <Link to={entityPath(i.kind, i.name)} className="inline-flex items-center gap-2 text-zinc-100 hover:text-accent-300">
                        <KindIcon kind={i.kind} size="sm" />
                        <span className="font-medium">{i.name}</span>
                      </Link>
                    ) : (
                      <span className="inline-flex items-center gap-2 text-zinc-200">
                        <KindIcon kind={i.kind} size="sm" />
                        <span className="font-medium">{i.name}</span>
                      </span>
                    )}
                    <div className="mt-0.5 font-mono text-[11px] text-zinc-600">{i.ref}</div>
                  </TD>
                  <TD className="text-xs text-zinc-400">{DEFINITION_FORMAT_LABELS[i.format]}</TD>
                  <TD>
                    <span className={clsx('rounded-md px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset', ACTION_STYLE[i.action])}>{i.action}</span>
                  </TD>
                  <TD className="max-w-[420px] text-xs">
                    {i.changes.length > 0 && <div className="text-zinc-400">{changeList(i.changes)}</div>}
                    {i.warnings.map((w, k) => (
                      <div key={k} className="text-amber-300">
                        {w}
                      </div>
                    ))}
                    {!i.changes.length && !i.warnings.length && <span className="text-zinc-600">—</span>}
                  </TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      )}
      {done && (
        <div className="border-t border-zinc-800/80 px-4 py-3">
          <ButtonLink to="/catalog" size="sm" variant="secondary" icon={<ArrowRight />}>
            Open the catalog
          </ButtonLink>
        </div>
      )}
    </SectionCard>
  );
}
