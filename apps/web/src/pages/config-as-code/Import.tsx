import { ArrowRight, Check, ClipboardCheck, Download, FileUp, Import as ImportIcon, KeyRound, ListTodo, PencilLine, SkipForward } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { CodeBlock } from '../../components/data';
import { Field, Input, KeyValueEditor, SegmentedControl, Textarea, Toggle } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { gitopsApi, type ImportNote, type ImportResponse, type PlanDetail } from './api';
import { reportPlan, summaryText, useRefreshAll } from './actions';
import { sendToEditor } from './Editor';
import { KindIcon, PlanBody, PlanStatusBadge, Section, SummaryChips, useGoToTab, useParam } from './parts';

type From = 'uptime-kuma' | 'datadog';
const MAX_BYTES = 9_000_000;

const FORMATS: Record<From, { label: string; file: string; help: string; placeholder: string }> = {
  'uptime-kuma': {
    label: 'Uptime Kuma',
    file: 'kuma-backup.json',
    help: 'In Uptime Kuma open Settings → Backup and export the JSON backup. Monitors, notifications, maintenance windows, status pages and tags are converted.',
    placeholder: '{ "version": "1.23.0", "notificationList": [...], "monitorList": [...] }',
  },
  datadog: {
    label: 'Datadog monitors',
    file: 'datadog-monitors.json',
    help: 'Paste the response of GET /api/v1/monitor (an array, {"monitors": [...]} or one monitor), or a monitor exported as JSON from the Datadog UI. Opsvorn never calls Datadog itself.',
    placeholder: '[{ "id": 123, "name": "High error rate", "type": "query alert", "query": "...", "message": "@slack-ops ..." }]',
  },
};

function downloadText(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ImportTab() {
  const [fromParam, setFrom] = useParam('from', 'uptime-kuma');
  const from: From = fromParam === 'datadog' ? 'datadog' : 'uptime-kuma';
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [secretName, setSecretName] = useState('');
  const [channelMap, setChannelMap] = useState<Record<string, string>>({});
  const [storeSecrets, setStoreSecrets] = useState(false);
  const [converted, setConverted] = useState<ImportResponse | null>(null);
  const [plan, setPlan] = useState<{ plan: PlanDetail; applied: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const isAdmin = useCan('admin');
  const isResponder = useCan('responder');
  const goTo = useGoToTab();
  const refresh = useRefreshAll();
  const fmt = FORMATS[from];

  const reset = () => {
    setConverted(null);
    setPlan(null);
  };
  const convert = useAction(
    () =>
      from === 'uptime-kuma'
        ? gitopsApi.importKuma({ backup: text, secretName: secretName.trim() || undefined, storeSecrets: storeSecrets || undefined })
        : gitopsApi.importDatadog({ monitors: text, channelMap: Object.keys(channelMap).length ? channelMap : undefined }),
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

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_BYTES) return void toast.error('The file is too large', { description: 'Imports are limited to 9 MB.' });
    setText(await file.text());
    setFileName(file.name);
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
            setFileName(null);
            reset();
          }}
          options={[
            { value: 'uptime-kuma', label: 'Uptime Kuma' },
            { value: 'datadog', label: 'Datadog monitors' },
          ]}
        />
        <p className="text-xs text-zinc-500">Imports convert another tool's export to documents. Nothing changes until you apply them.</p>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(320px,400px)]">
        <Section
          title={`${fmt.label} export`}
          actions={
            <>
              <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} />
              <Button size="xs" icon={<FileUp />} onClick={() => fileRef.current?.click()}>
                Choose file
              </Button>
            </>
          }
        >
          <p className="mb-2 text-xs text-zinc-500">{fmt.help}</p>
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void onFile(e.dataTransfer.files?.[0]);
            }}
          >
            <Textarea
              mono
              rows={14}
              value={text}
              spellCheck={false}
              onChange={(e) => {
                setText(e.target.value);
                setFileName(null);
                reset();
              }}
              placeholder={`${fmt.placeholder}\n\nPaste the JSON here, or drop the file.`}
              aria-label={`${fmt.label} JSON`}
              className="text-[11.5px]"
            />
          </div>
          {fileName && (
            <p className="mt-1.5 text-[11px] text-zinc-500">
              {fileName} · {(text.length / 1024).toFixed(0)} KB
            </p>
          )}
        </Section>

        <Section title="Options">
          <div className="space-y-4">
            {from === 'uptime-kuma' ? (
              <>
                <Field label="Secret name" hint="Notification tokens and monitor passwords become references to this Opsvorn secret.">
                  <Input value={secretName} onChange={(e) => setSecretName(e.target.value)} placeholder="uptime-kuma-import" mono />
                </Field>
                <Toggle
                  size="sm"
                  checked={storeSecrets}
                  disabled={!isAdmin}
                  onChange={setStoreSecrets}
                  label="Store the credentials"
                  description={
                    isAdmin
                      ? 'Save the credentials found in the backup in that secret, so the documents apply as they are. Otherwise create the secret yourself.'
                      : 'Admins can store the credentials found in the backup as an Opsvorn secret.'
                  }
                />
              </>
            ) : (
              <Field label="Notification handles" hint="Map Datadog @handles (without the @) to Opsvorn notification channel names. Unmapped handles are listed as to-dos.">
                <KeyValueEditor value={channelMap} onChange={setChannelMap} keyPlaceholder="slack-ops" valuePlaceholder="ops-slack" addLabel="Add handle" />
              </Field>
            )}
            <Button variant="primary" icon={<ImportIcon />} className="w-full justify-center" disabled={!text.trim()} loading={convert.isPending} onClick={() => convert.mutate()}>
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
              <Button size="xs" variant="primary" icon={<ClipboardCheck />} loading={preview.isPending} disabled={!total} onClick={() => preview.mutate(converted.yaml)}>
                Preview plan
              </Button>
            </>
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
                  <p className="mt-1.5 text-zinc-500">
                    Create {new Set(converted.secrets.map((s) => s.name)).size === 1 ? 'this secret' : 'these secrets'} under Secrets (or with{' '}
                    <code className="text-zinc-400">vigilctl secrets set</code>) before applying.
                  </p>
                )}
              </div>
            )}
            <NoteList title="To do after importing" icon={<ListTodo className="size-3.5 text-amber-400" />} notes={converted.todos} />
            <NoteList title="Not converted" icon={<SkipForward className="size-3.5 text-zinc-500" />} notes={converted.skipped} />
            {total > 0 && <CodeBlock code={converted.yaml} label={`${from}-import.yaml`} />}
          </div>
        </Section>
      )}

      {plan && converted && (
        <Section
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
                    title: `Apply the ${fmt.label} import?`,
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
