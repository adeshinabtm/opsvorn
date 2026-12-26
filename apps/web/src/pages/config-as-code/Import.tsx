import { ArrowRight, Check, ClipboardCheck, Download, FileText, FileUp, Import as ImportIcon, KeyRound, ListTodo, PencilLine, SkipForward, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CodeBlock, CopyField } from '../../components/data';
import { Field, Input, KeyValueEditor, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { gitopsApi, type ImportNote, type ImportResponse, type PlanDetail } from './api';
import { reportPlan, summaryText, useRefreshAll } from './actions';
import { sendToEditor } from './Editor';
import { KindIcon, PlanBody, PlanStatusBadge, Section, SummaryChips, useGoToTab, useParam } from './parts';

interface Tool {
  label: string;
  /** What to export and where to find it. */
  help: string;
  accept: string;
  placeholder: string;
  /** Takes any number of files. */
  several?: boolean;
  /** Names of the other tool that can stand for notification channels. */
  channels?: { hint: string; example: string };
  /** Prometheus metrics are stored differently depending on how they arrive. */
  prometheus?: boolean;
  /** Its files can hold credentials. */
  secrets?: boolean;
  /** Command that reads straight from the tool. */
  command?: string;
}

const MAX_BYTES = 9_000_000;

const TOOLS = {
  grafana: {
    label: 'Grafana',
    help: 'Dashboards: open Export (or Share → Export) and save the JSON. Alert rules: Alerting → Alert rules → Export, as JSON or YAML. Panels and rules on Prometheus and Loki are translated.',
    accept: '.json,.yaml,.yml',
    placeholder: '{ "title": "Checkout", "schemaVersion": 39, "panels": [...] }',
    several: true,
    channels: { hint: 'Map contact points or labels such as team:payments to Opsvorn notification channels. “default” covers every other alert.', example: 'team:payments' },
    prometheus: true,
    command: 'GRAFANA_TOKEN=… opsvornctl import grafana --from https://grafana.example.com --out opsvorn/grafana.yaml',
  },
  prometheus: {
    label: 'Prometheus',
    help: 'Alerting rule files of Prometheus, Mimir, Thanos or Loki, a PrometheusRule from Kubernetes, or the answer of GET /api/v1/rules. Recording rules are written out in the alerts that use them.',
    accept: '.yaml,.yml,.rules,.json',
    placeholder: 'groups:\n  - name: checkout\n    rules:\n      - alert: HighErrorRate\n        expr: ...',
    several: true,
    channels: { hint: 'Map labels such as severity:critical to Opsvorn notification channels. “default” covers every other alert.', example: 'severity:critical' },
    prometheus: true,
    command: 'opsvornctl import prometheus --from https://prometheus.example.com --out opsvorn/alerts.yaml',
  },
  datadog: {
    label: 'Datadog',
    help: 'Dashboards: Configure → Export dashboard JSON. Monitors: Edit → Export monitor. Synthetic tests: the answer of GET /api/v1/synthetics/tests. The command below reads everything at once.',
    accept: '.json,application/json',
    placeholder: '[{ "id": 123, "name": "High error rate", "type": "query alert", "query": "...", "message": "@slack-ops ..." }]',
    several: true,
    channels: { hint: 'Map Datadog @handles (without the @) to Opsvorn notification channels. Unmapped handles are listed as to-dos.', example: 'slack-ops' },
    secrets: true,
    command: 'DD_API_KEY=… DD_APP_KEY=… opsvornctl import datadog --api --out opsvorn/datadog.yaml',
  },
  dynatrace: {
    label: 'Dynatrace',
    help: 'Add dashboards that you downloaded in the Dashboards app, or the JSON of classic dashboards, metric events, anomaly detectors and synthetic monitors from the API. The command below reads all of them from your environment.',
    accept: '.json,application/json',
    placeholder: '{ "items": [{ "schemaId": "builtin:anomaly-detection.metric-events", "value": { "summary": "Many failed orders", ... } }] }',
    several: true,
    channels: { hint: 'Map tags or metadata of your alerts to Opsvorn notification channels. “default” covers every other alert.', example: 'team:payments' },
    secrets: true,
    command: 'DYNATRACE_TOKEN=… DYNATRACE_PLATFORM_TOKEN=… opsvornctl import dynatrace --from https://abc12345.live.dynatrace.com --out opsvorn/dynatrace.yaml',
  },
  newrelic: {
    label: 'New Relic',
    help: 'Dashboards: open the … menu, choose “Copy JSON to clipboard” and paste it. Alert conditions and synthetic monitors: the answers of NerdGraph, or the YAML files of quickstarts. The command below reads everything at once, with the scripts of synthetic monitors.',
    accept: '.json,.yaml,.yml',
    placeholder: '{ "name": "Checkout", "pages": [{ "name": "Overview", "widgets": [{ "title": "Requests", "rawConfiguration": { ... } }] }] }',
    several: true,
    channels: { hint: 'Map the policies of your conditions, such as policy:Payments, to Opsvorn notification channels. “default” covers every other alert.', example: 'policy:Payments' },
    secrets: true,
    command: 'NEW_RELIC_API_KEY=… opsvornctl import newrelic --api --out opsvorn/newrelic.yaml',
  },
  splunk: {
    label: 'Splunk',
    help: 'Add savedsearches.conf together with macros.conf and eventtypes.conf, the XML files of dashboards (data/ui/views), or the source of a Dashboard Studio dashboard. Splunk Cloud has no files to copy, so use the command below there.',
    accept: '.conf,.xml,.json',
    placeholder: '[Checkout errors]\nsearch = index=shop level=error\ncron_schedule = */5 * * * *\ncounttype = number of events\n...',
    several: true,
    channels: { hint: 'Map e-mail addresses, Slack channels or webhook addresses of your alerts to Opsvorn notification channels. “default” covers every other alert.', example: 'oncall@example.com' },
    command: 'SPLUNK_TOKEN=… opsvornctl import splunk --from https://splunk.example.com:8089 --out opsvorn/splunk.yaml',
  },
  'uptime-kuma': {
    label: 'Uptime Kuma',
    help: 'In Uptime Kuma open Settings → Backup and export the JSON backup. Monitors, notifications, maintenance windows, status pages and tags are converted.',
    accept: '.json,application/json',
    placeholder: '{ "version": "1.23.0", "notificationList": [...], "monitorList": [...] }',
    secrets: true,
  },
} satisfies Record<string, Tool>;
type From = keyof typeof TOOLS;

interface Upload {
  name: string;
  text: string;
}

const sizeText = (chars: number) => (chars < 1_000_000 ? `${Math.max(1, Math.round(chars / 1024))} KB` : `${(chars / 1_048_576).toFixed(1)} MB`);

function downloadText(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ImportTab() {
  const [fromParam, setFrom] = useParam('from', 'grafana');
  const from: From = Object.hasOwn(TOOLS, fromParam) ? (fromParam as From) : 'grafana';
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Upload[]>([]);
  const [secretName, setSecretName] = useState('');
  const [channelMap, setChannelMap] = useState<Record<string, string>>({});
  const [metricsFrom, setMetricsFrom] = useState<'remote_write' | 'scrape'>('remote_write');
  const [storeSecrets, setStoreSecrets] = useState(false);
  const [converted, setConverted] = useState<ImportResponse | null>(null);
  const [plan, setPlan] = useState<{ plan: PlanDetail; applied: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const planRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (plan) planRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [plan]);
  const isAdmin = useCan('admin');
  const isResponder = useCan('responder');
  const goTo = useGoToTab();
  const refresh = useRefreshAll();
  const tool: Tool = TOOLS[from];

  const reset = () => {
    setConverted(null);
    setPlan(null);
  };
  const convert = useAction(
    (store: boolean) => {
      const channels = Object.keys(channelMap).length ? channelMap : undefined;
      const secrets = tool.secrets ? { secretName: secretName.trim() || undefined, storeSecrets: store || undefined } : {};
      if (from === 'uptime-kuma') return gitopsApi.importKuma({ backup: files[0]?.text ?? text, ...secrets });
      return gitopsApi.importFiles(from, { files: files.length ? files : [{ text }], channelMap: channels, metricsFrom, ...secrets });
    },
    {
      onSuccess: (r) => {
        setConverted(r);
        setPlan(null);
        if (r.secretsStored.length) refresh();
      },
    },
  );
  const preview = useAction((yaml: string) => gitopsApi.preview({ yaml }), { onSuccess: ({ plan }) => setPlan({ plan, applied: false }) });
  const apply = useAction((yaml: string) => gitopsApi.apply({ yaml }), {
    onSuccess: ({ plan }) => {
      refresh();
      reportPlan(plan);
      setPlan({ plan, applied: true });
    },
  });

  const addFiles = async (list: FileList | null) => {
    const chosen = [...(list ?? [])];
    if (!chosen.length) return;
    const kept = tool.several ? files.filter((f) => !chosen.some((c) => c.name === f.name)) : [];
    const added = tool.several ? chosen : chosen.slice(0, 1);
    const size = added.reduce((n, f) => n + f.size, 0) + kept.reduce((n, f) => n + f.text.length, 0);
    if (size > MAX_BYTES) return void toast.error('Too much at once', { description: 'An import can hold 9 MB. Import the rest separately, or use opsvornctl.' });
    setFiles([...kept, ...(await Promise.all(added.map(async (f) => ({ name: f.name, text: await f.text() }))))]);
    setText('');
    reset();
  };

  const total = converted ? Object.values(converted.counts).reduce((a, b) => a + b, 0) : 0;
  const deletes = plan?.plan.summary.delete ?? 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl<From>
          value={from}
          onChange={(v) => {
            setFrom(v);
            setText('');
            setFiles([]);
            setChannelMap({});
            reset();
          }}
          options={(Object.keys(TOOLS) as From[]).map((value) => ({ value, label: TOOLS[value].label }))}
        />
        <p className="text-xs text-zinc-500">Imports convert another tool's export to documents. Nothing changes until you apply them.</p>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(320px,400px)]">
        <Section
          title={`${tool.label} export`}
          actions={
            <>
              <input
                ref={fileRef}
                type="file"
                accept={tool.accept}
                multiple={tool.several}
                className="hidden"
                onChange={(e) => {
                  void addFiles(e.target.files).finally(() => {
                    if (fileRef.current) fileRef.current.value = '';
                  });
                }}
              />
              <Button size="xs" icon={<FileUp />} onClick={() => fileRef.current?.click()}>
                {!tool.several ? 'Choose file' : files.length ? 'Add files' : 'Choose files'}
              </Button>
            </>
          }
        >
          <p className="mb-2 text-xs text-zinc-500">{tool.help}</p>
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void addFiles(e.dataTransfer.files);
            }}
          >
            {files.length ? (
              <ul className="max-h-80 divide-y divide-zinc-800 overflow-y-auto rounded-lg border border-zinc-800" aria-label="Files to import">
                {files.map((f) => (
                  <li key={f.name} className="flex items-center gap-2.5 px-3 py-2 text-[13px]">
                    <FileText className="size-4 shrink-0 text-zinc-500" />
                    <span className="min-w-0 flex-1 truncate text-zinc-200" title={f.name}>
                      {f.name}
                    </span>
                    <span className="tabular shrink-0 text-xs text-zinc-500">{sizeText(f.text.length)}</span>
                    <IconButton
                      size="sm"
                      label={`Remove ${f.name}`}
                      onClick={() => {
                        setFiles(files.filter((x) => x !== f));
                        reset();
                      }}
                    >
                      <X />
                    </IconButton>
                  </li>
                ))}
              </ul>
            ) : (
              <Textarea
                mono
                rows={14}
                value={text}
                spellCheck={false}
                onChange={(e) => {
                  setText(e.target.value);
                  reset();
                }}
                placeholder={`${tool.placeholder}\n\nPaste it here, or drop ${tool.several ? 'files' : 'the file'}.`}
                aria-label={`${tool.label} export`}
                className="text-[11.5px]"
              />
            )}
          </div>
          {tool.command && (
            <div className="mt-3">
              <p className="mb-1.5 text-xs text-zinc-500">Or let the command-line tool read everything from {tool.label} with a read-only key:</p>
              <CopyField value={tool.command} />
            </div>
          )}
        </Section>

        <Section title="Options">
          <div className="space-y-4">
            {tool.secrets && (
              <Field label="Secret name" hint="Tokens and passwords found in the files become references to this Opsvorn secret.">
                <Input value={secretName} onChange={(e) => setSecretName(e.target.value)} placeholder={`${from}-import`} mono />
              </Field>
            )}
            {tool.secrets && (
              <Toggle
                size="sm"
                checked={storeSecrets}
                disabled={!isAdmin}
                onChange={setStoreSecrets}
                label="Store the credentials"
                description={
                  isAdmin
                    ? 'Save the credentials found in the files as an Opsvorn secret, so the documents apply as they are. Otherwise create the secret yourself.'
                    : 'Admins can store the credentials found in the files as an Opsvorn secret.'
                }
              />
            )}
            {tool.channels && (
              <Field label="Notification channels" hint={tool.channels.hint}>
                <KeyValueEditor key={from} value={channelMap} onChange={setChannelMap} keyPlaceholder={tool.channels.example} valuePlaceholder="ops-slack" addLabel="Add channel" />
              </Field>
            )}
            {tool.prometheus && (
              <Field label="How Prometheus metrics reach Opsvorn" hint="Scraped histograms are stored as distributions, so their queries are written differently.">
                <Select value={metricsFrom} onChange={(e) => setMetricsFrom(e.target.value as typeof metricsFrom)}>
                  <option value="remote_write">Prometheus sends them (remote write)</option>
                  <option value="scrape">Opsvorn or its agent scrapes them</option>
                </Select>
              </Field>
            )}
            <Button
              variant="primary"
              icon={<ImportIcon />}
              className="w-full justify-center"
              disabled={!files.length && !text.trim()}
              loading={convert.isPending}
              onClick={() => convert.mutate(storeSecrets)}
            >
              Convert
            </Button>
          </div>
        </Section>
      </div>

      {converted && (
        <Section
          title={
            <span className="flex items-center gap-2">
              Converted {total} document{total === 1 ? '' : 's'}
            </span>
          }
          actions={
            <Button size="xs" variant="primary" icon={<ClipboardCheck />} loading={preview.isPending} disabled={!total} onClick={() => preview.mutate(converted.yaml)}>
              Preview plan
            </Button>
          }
        >
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {Object.entries(converted.counts)
                .filter(([, n]) => n > 0)
                .map(([k, n]) => (
                  <span key={k} className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1 text-xs text-zinc-300">
                    <KindIcon kind={k} />
                    <span className="tabular font-medium text-zinc-100">{n}</span> {k}
                  </span>
                ))}
            </div>
            {converted.secrets.length > 0 && (
              <div className="rounded-lg border border-zinc-800 px-3 py-2.5 text-xs">
                <div className="mb-1.5 flex items-center gap-1.5 font-medium text-zinc-300">
                  <KeyRound className="size-3.5 text-zinc-500" />
                  Secret references
                  {converted.secretsStored.length > 0 && <Badge tone="emerald">stored</Badge>}
                </div>
                <div className="flex flex-wrap gap-1">
                  {converted.secrets.map((s) => (
                    <code key={`${s.name}/${s.key}`} className="rounded bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-zinc-300">
                      {s.name}/{s.key}
                    </code>
                  ))}
                </div>
                {!converted.secretsStored.length && (
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                    {isAdmin && (
                      <Button
                        size="xs"
                        icon={<KeyRound />}
                        loading={convert.isPending}
                        onClick={() => {
                          setStoreSecrets(true);
                          convert.mutate(true);
                        }}
                      >
                        Store the credentials from the files
                      </Button>
                    )}
                    <p className="text-zinc-500">
                      {isAdmin ? 'Or create' : 'Create'} {new Set(converted.secrets.map((s) => s.name)).size === 1 ? 'this secret' : 'these secrets'} under Secrets (or with{' '}
                      <code className="text-zinc-400">opsvornctl secrets set</code>) before applying.
                    </p>
                  </div>
                )}
              </div>
            )}
            <NoteList title="To do after importing" icon={<ListTodo className="size-3.5 text-amber-400" />} notes={converted.todos} />
            <NoteList title="Not converted" icon={<SkipForward className="size-3.5 text-zinc-500" />} notes={converted.skipped} />
          </div>
        </Section>
      )}

      {plan && converted && (
        <Section
          ref={planRef}
          className="scroll-mt-20"
          title={
            <span className="flex items-center gap-2">
              {plan.applied ? 'Result' : 'Plan'}
              <PlanStatusBadge status={plan.plan.status} />
            </span>
          }
          actions={
            plan.applied ? (
              <Button size="xs" variant="ghost" icon={<ArrowRight />} onClick={() => goTo('resources', { managed: 'managed' })}>
                Managed resources
              </Button>
            ) : (
              <Button
                size="xs"
                variant={deletes ? 'danger' : 'primary'}
                icon={<Check />}
                disabled={!isResponder || plan.plan.status !== 'planned'}
                title={isResponder ? undefined : 'Applying needs the responder role'}
                loading={apply.isPending}
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: `Apply the ${tool.label} import?`,
                    message: `${summaryText(plan.plan.summary)}. The resources become managed by code.`,
                    confirmLabel: 'Apply',
                    danger: deletes > 0,
                  });
                  if (ok) apply.mutate(converted.yaml);
                }}
              >
                Apply
              </Button>
            )
          }
        >
          <SummaryChips summary={plan.plan.summary} className="mb-3" />
          <PlanBody plan={plan.plan} />
        </Section>
      )}

      {converted && total > 0 && (
        <Section
          title="Documents"
          actions={
            <>
              <Button size="xs" variant="ghost" icon={<Download />} onClick={() => downloadText(`${from}-import.yaml`, converted.yaml)}>
                Download
              </Button>
              <Button
                size="xs"
                icon={<PencilLine />}
                onClick={() => {
                  sendToEditor(converted.yaml);
                  goTo('editor');
                }}
              >
                Open in editor
              </Button>
            </>
          }
        >
          <CodeBlock code={converted.yaml} label={`${from}-import.yaml`} />
        </Section>
      )}
    </div>
  );
}

function NoteList({ title, icon, notes }: { title: string; icon: ReactNode; notes: ImportNote[] }) {
  const [all, setAll] = useState(false);
  if (!notes.length) return null;
  const shown = all ? notes : notes.slice(0, 8);
  return (
    <div className="rounded-lg border border-zinc-800 px-3 py-2.5 text-xs">
      <div className="mb-1.5 flex items-center gap-1.5 font-medium text-zinc-300">
        {icon}
        {title}
        <span className="tabular text-zinc-500">{notes.length}</span>
      </div>
      <ul className="space-y-1 text-zinc-400">
        {shown.map((n, i) => (
          <li key={i} className="flex gap-2">
            {(n.kind || n.name) && (
              <span className="shrink-0 font-mono text-[11px] text-zinc-500">
                {n.kind}
                {n.name ? `/${n.name}` : ''}
              </span>
            )}
            <span>{n.message}</span>
          </li>
        ))}
      </ul>
      {notes.length > shown.length || all ? (
        <button type="button" onClick={() => setAll((v) => !v)} className="mt-1.5 cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-300">
          {all ? 'Show fewer' : `Show all ${notes.length}`}
        </button>
      ) : null}
    </div>
  );
}
