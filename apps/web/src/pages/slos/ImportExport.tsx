import { AlertTriangle, CheckCircle2, Download, FileUp, Import, Upload, XCircle } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { CodeBlock, EmptyState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Textarea } from '../../components/form';
import { Badge, Button, Card } from '../../components/ui';
import { download, sloApi } from './api';
import type { ImportResponse } from './types';

const OPENSLO_SAMPLE = `apiVersion: openslo/v1
kind: SLO
metadata:
  name: checkout-requests
  displayName: Checkout requests
  labels:
    team: payments
  annotations:
    opsvorn.com/group-by: region
spec:
  description: Checkout API requests succeed
  service: checkout
  indicator:
    metadata:
      name: checkout-requests-sli
    spec:
      ratioMetric:
        counter: true
        bad:
          metricSource:
            type: Opsvorn
            spec:
              source: spans
              query: service:checkout status:error
              entryOnly: true
        total:
          metricSource:
            type: Opsvorn
            spec:
              source: spans
              query: service:checkout
              entryOnly: true
  timeWindow:
    - duration: 28d
      isRolling: true
  budgetingMethod: Occurrences
  objectives:
    - displayName: Checkout requests
      target: 0.999
  alertPolicies:
    - kind: AlertPolicy
      metadata:
        name: fast-burn
      spec:
        description: Fast burn
        alertWhenBreaching: true
        conditions:
          - kind: AlertCondition
            metadata:
              name: fast-burn-condition
            spec:
              severity: page
              condition:
                kind: burnrate
                op: gte
                threshold: 14.4
                lookbackWindow: 1h
                alertAfter: 5m
`;

const SLOTH_SAMPLE = `version: prometheus/v1
service: checkout
labels:
  team: payments
slos:
  - name: requests-availability
    objective: 99.9
    description: Checkout requests succeed
    sli:
      events:
        error_query: sum(rate(http_requests_total{job="checkout",code=~"5.."}[{{.window}}]))
        total_query: sum(rate(http_requests_total{job="checkout"}[{{.window}}]))
    alerting:
      name: CheckoutAvailability
      page_alert:
        labels:
          severity: page
      ticket_alert:
        labels:
          severity: ticket
`;

const ACTION_META = {
  create: { label: 'Create', tone: 'emerald' },
  update: { label: 'Update', tone: 'sky' },
  skip: { label: 'Skip', tone: 'rose' },
} as const;

function Result({ res }: { res: ImportResponse }) {
  const failed = res.slos.filter((s) => s.error).length;
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5 text-xs">
        {res.errors.length || failed ? <XCircle className="size-4 text-rose-400" /> : <CheckCircle2 className="size-4 text-emerald-400" />}
        <span className="font-medium text-zinc-200">
          {res.dryRun ? 'Preview' : 'Imported'} · {res.format === 'openslo' ? 'OpenSLO' : res.format === 'sloth' ? 'Sloth' : 'Unknown format'}
        </span>
        <span className="text-zinc-500">
          {res.slos.length} SLO{res.slos.length === 1 ? '' : 's'}
          {failed ? `, ${failed} with problems` : ''}
        </span>
      </div>
      {res.errors.length > 0 && (
        <ul className="flex flex-col gap-1 border-b border-zinc-800/70 bg-rose-500/[0.04] px-4 py-2.5 text-xs text-rose-200">
          {res.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {res.warnings.length > 0 && (
        <ul className="flex flex-col gap-1 border-b border-zinc-800/70 bg-amber-500/[0.04] px-4 py-2.5 text-xs text-amber-200">
          {res.warnings.map((w) => (
            <li key={w} className="flex gap-1.5">
              <AlertTriangle className="mt-0.5 size-3 shrink-0" />
              {w}
            </li>
          ))}
        </ul>
      )}
      {res.slos.length > 0 && (
        <Table>
          <THead>
            <TH>SLO</TH>
            <TH>Action</TH>
            <TH>Notes</TH>
          </THead>
          <tbody>
            {res.slos.map((s, i) => {
              const meta = ACTION_META[s.action] ?? ACTION_META.skip;
              return (
                <TR key={`${s.name}-${i}`}>
                  <TD className="font-medium text-zinc-100">
                    {s.id && !res.dryRun ? (
                      <Link to={`/slos/${s.id}`} className="hover:text-zinc-50">
                        {s.name}
                      </Link>
                    ) : (
                      s.name
                    )}
                  </TD>
                  <TD>
                    <Badge tone={meta.tone}>{res.dryRun || s.action === 'skip' ? meta.label : `${meta.label}d`}</Badge>
                  </TD>
                  <TD className="text-xs">
                    {s.error && <div className="text-rose-300">{s.error}</div>}
                    {s.warnings.map((w) => (
                      <div key={w} className="text-amber-200/90">
                        {w}
                      </div>
                    ))}
                    {!s.error && !s.warnings.length && <span className="text-zinc-500">—</span>}
                  </TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

export default function ImportExport() {
  useDocumentTitle('Import SLOs');
  const canEdit = useCan('responder');
  const [text, setText] = useState('');
  const [result, setResult] = useState<ImportResponse | null>(null);
  const [sample, setSample] = useState<'openslo' | 'sloth'>('openslo');
  const file = useRef<HTMLInputElement>(null);

  const run = useAction((dryRun: boolean) => sloApi.importYaml(text, dryRun), {
    invalidate: (_d, dryRun) => (dryRun ? [] : ['slos', 'overview']),
    success: (d, dryRun) => {
      if (dryRun) return undefined;
      const done = d.slos.filter((s) => !s.error).length;
      return done ? `Imported ${done} SLO${done === 1 ? '' : 's'}` : undefined;
    },
    onSuccess: setResult,
  });

  const loadFile = async (f: File | undefined) => {
    if (!f) return;
    setText(await f.text());
    setResult(null);
  };

  const canImport = !!result?.dryRun && !result.errors.length && result.slos.some((s) => !s.error);
  return (
    <>
      <PageHeader
        back={{ to: '/slos', label: 'SLOs' }}
        title="Import and export"
        description="Bring SLOs in from OpenSLO v1 or Sloth specs, and export them as OpenSLO to keep in version control. Imports match existing SLOs by name and update them."
        icon={<Import />}
        actions={
          <Button icon={<Download />} onClick={() => download('/slos/export')}>
            Export all SLOs
          </Button>
        }
      />
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_420px]">
        <div className="flex flex-col gap-4">
          <SectionCard
            title="Import"
            icon={<Upload />}
            description="Paste YAML or pick a file. Several documents separated by --- are fine; Prometheus queries become Opsvorn metric queries."
            actions={
              <>
                <input
                  ref={file}
                  type="file"
                  accept=".yaml,.yml,.json,application/yaml,text/yaml"
                  className="hidden"
                  onChange={(e) => {
                    void loadFile(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <Button size="xs" icon={<FileUp />} onClick={() => file.current?.click()}>
                  Choose file
                </Button>
              </>
            }
          >
            <Textarea
              mono
              rows={16}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setResult(null);
              }}
              placeholder="apiVersion: openslo/v1&#10;kind: SLO&#10;…"
              aria-label="SLO YAML"
              className="min-h-[280px]"
            />
            <div className="mt-3 flex items-center justify-end gap-2">
              <span className="mr-auto text-[11px] text-zinc-500">Preview first: nothing changes until you import.</span>
              <Button loading={run.isPending && run.variables === true} disabled={!text.trim()} onClick={() => run.mutate(true)}>
                Preview
              </Button>
              {canEdit && (
                <Button variant="primary" loading={run.isPending && run.variables === false} disabled={!canImport} onClick={() => run.mutate(false)}>
                  Import
                </Button>
              )}
            </div>
          </SectionCard>
          {result ? (
            <Result res={result} />
          ) : (
            <Card>
              <EmptyState compact icon={<Import />} title="Nothing previewed yet" description="The preview lists each SLO, whether it would be created or update an existing one, and anything Opsvorn had to adapt." />
            </Card>
          )}
        </div>
        <SectionCard
          title="Examples"
          description="Opsvorn reads its own metrics, spans, logs and RUM sources, and Prometheus or Datadog metric queries."
          actions={
            <Button
              size="xs"
              onClick={() => {
                setText(sample === 'openslo' ? OPENSLO_SAMPLE : SLOTH_SAMPLE);
                setResult(null);
              }}
            >
              Use example
            </Button>
          }
        >
          <SegmentedControl
            size="sm"
            className="mb-3"
            options={[
              { value: 'openslo', label: 'OpenSLO' },
              { value: 'sloth', label: 'Sloth' },
            ]}
            value={sample}
            onChange={setSample}
          />
          <CodeBlock code={sample === 'openslo' ? OPENSLO_SAMPLE : SLOTH_SAMPLE} label={sample === 'openslo' ? 'checkout-requests.yaml' : 'checkout.sloth.yaml'} className="max-h-[520px] overflow-y-auto" />
        </SectionCard>
      </div>
    </>
  );
}
