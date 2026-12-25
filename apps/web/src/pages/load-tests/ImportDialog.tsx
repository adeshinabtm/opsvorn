import { clsx } from 'clsx';
import { Activity, ArrowLeft, Code2, FileCode2, FileJson, FileUp, Globe, Package, Terminal, TriangleAlert } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { EXECUTOR_META, maxVusOf } from '@shared/loadtest';
import { CodeBlock } from '../../components/data';
import { Checkbox, Field, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useAction, useMonitors } from '../../lib/hooks';
import { pluralize } from '../../lib/format';
import { loadApi, type ImportDraft, type ImportSource } from './api';
import { MethodBadge } from './util';

const SOURCES: Array<{ id: ImportSource; label: string; icon: ReactNode; description: string; placeholder?: string; accept?: string }> = [
  {
    id: 'curl',
    label: 'curl commands',
    icon: <Terminal />,
    description: 'One or more curl commands, e.g. from "Copy as cURL" in browser dev tools.',
    placeholder: "curl 'https://shop.example.com/api/cart' -H 'Authorization: Bearer …' --data-raw '{\"sku\":\"A1\"}'",
  },
  { id: 'har', label: 'HAR recording', icon: <Globe />, description: 'A browser session saved as HAR. Static assets and third-party hosts are dropped by default.', accept: '.har,.json' },
  { id: 'openapi', label: 'OpenAPI spec', icon: <FileCode2 />, description: 'An OpenAPI 3 spec, JSON or YAML. Pick the operations to load.', accept: '.json,.yaml,.yml' },
  { id: 'postman', label: 'Postman collection', icon: <Package />, description: 'A v2.0 or v2.1 collection export. Folders become groups and variables carry over.', accept: '.json' },
  {
    id: 'k6',
    label: 'k6 script',
    icon: <Code2 />,
    description: 'A k6 JavaScript test, run as is. Its options become the scenarios and thresholds.',
    placeholder: "import http from 'k6/http';\nimport { check } from 'k6';\n\nexport const options = { vus: 10, duration: '1m' };\n\nexport default function () {\n  const res = http.get(`${__ENV.BASE_URL}/`);\n  check(res, { 'status is 200': (r) => r.status === 200 });\n}",
    accept: '.js,.mjs',
  },
  { id: 'monitor', label: 'API or HTTP monitor', icon: <Activity />, description: 'Turn a synthetic monitor into a load test: same requests, checks and extractions.' },
  { id: 'opsvorn', label: 'Opsvorn export', icon: <FileJson />, description: 'A test exported from Opsvorn (Export JSON), e.g. from another workspace.', accept: '.json' },
];

/**
 * Turns a curl command, HAR, OpenAPI spec, Postman collection, k6 script, monitor or Opsvorn export into a draft
 * test and opens it in the editor. Nothing is saved until the editor saves.
 */
export function ImportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const [source, setSource] = useState<ImportSource | null>(null);
  const [content, setContent] = useState('');
  const [fileName, setFileName] = useState('');
  const [monitorId, setMonitorId] = useState('');
  const [keepStatic, setKeepStatic] = useState(false);
  const [draft, setDraft] = useState<ImportDraft | null>(null);
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [builtFrom, setBuiltFrom] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const monitors = useMonitors();
  const importable = useMemo(() => (monitors.data ?? []).filter((m) => m.type === 'http' || m.type === 'api'), [monitors.data]);
  const meta = SOURCES.find((s) => s.id === source);

  const reset = () => {
    setSource(null);
    setContent('');
    setFileName('');
    setMonitorId('');
    setDraft(null);
    setPicked(null);
    setKeepStatic(false);
  };
  const close = () => {
    reset();
    onClose();
  };

  const preview = useAction(
    (operations: string[] | null) =>
      loadApi.preview({ source: source!, content: source === 'monitor' ? undefined : content, monitorId: source === 'monitor' ? monitorId : undefined, operations, keepStatic }),
    {
      onSuccess: (d, operations) => {
        setDraft(d);
        if (!d.operations) return;
        const ids = operations ?? d.operations.map((o) => o.id);
        setBuiltFrom(opsKey(ids));
        if (!operations) setPicked(new Set(ids));
      },
    },
  );

  const open_ = (d: ImportDraft) => {
    close();
    navigate('/load-tests/new', { state: { draft: d } });
  };

  const ready = source === 'monitor' ? Boolean(monitorId) : Boolean(content.trim());
  const opsChanged = Boolean(draft?.operations && picked && opsKey([...picked]) !== builtFrom);

  const footer = !source ? (
    <Button variant="ghost" onClick={close}>
      Cancel
    </Button>
  ) : (
    <>
      <Button variant="ghost" icon={<ArrowLeft />} onClick={() => (draft ? setDraft(null) : reset())} className="mr-auto">
        Back
      </Button>
      {!draft ? (
        <Button variant="primary" onClick={() => preview.mutate(null)} loading={preview.isPending} disabled={!ready}>
          Preview
        </Button>
      ) : (
        <>
          {opsChanged && (
            <Button onClick={() => preview.mutate([...picked!])} loading={preview.isPending} disabled={!picked!.size}>
              Update preview
            </Button>
          )}
          <Button variant="primary" onClick={() => open_(draft)} disabled={opsChanged || (!draft.steps && draft.kind !== 'script')}>
            Open in editor
          </Button>
        </>
      )}
    </>
  );

  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      icon={<FileUp />}
      title={meta ? `Import from ${meta.label}` : 'Import a load test'}
      description={meta?.description ?? 'Start from traffic you already have. You review and scale the draft in the editor before anything is saved.'}
      footer={footer}
    >
      {!source ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {SOURCES.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSource(s.id)}
              className="focus-ring flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-900"
            >
              <span className="mt-0.5 text-accent-300 [&_svg]:size-4">{s.icon}</span>
              <span>
                <span className="block text-[13px] font-medium text-zinc-100">{s.label}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-zinc-500">{s.description}</span>
              </span>
            </button>
          ))}
        </div>
      ) : draft ? (
        <DraftPreview draft={draft} picked={picked} setPicked={setPicked} />
      ) : source === 'monitor' ? (
        <Field label="Monitor" hint={importable.length ? undefined : 'No API or HTTP monitors yet.'}>
          <Select
            value={monitorId}
            onChange={(e) => setMonitorId(e.target.value)}
            placeholder="Pick a monitor…"
            options={importable.map((m) => ({ value: m.id, label: `${m.name} (${m.type === 'api' ? 'API' : 'HTTP'})` }))}
          />
        </Field>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs text-zinc-500">{fileName ? `Loaded ${fileName}` : source === 'curl' ? 'Paste commands' : 'Paste or upload'}</span>
            {meta?.accept && (
              <>
                <Button size="xs" variant="ghost" icon={<FileUp />} onClick={() => fileRef.current?.click()}>
                  Upload file
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept={meta.accept}
                  className="hidden"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (!f) return;
                    setContent(await f.text());
                    setFileName(f.name);
                  }}
                />
              </>
            )}
          </div>
          <Textarea
            mono
            rows={12}
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              setFileName('');
            }}
            placeholder={meta?.placeholder ?? (source === 'openapi' ? 'openapi: 3.0.0\ninfo:\n  title: Shop API\n…' : '{ … }')}
            className="text-xs"
          />
          {source === 'har' && (
            <Toggle
              checked={keepStatic}
              onChange={setKeepStatic}
              size="sm"
              label="Keep static assets and third-party requests"
              description="Assets usually come from a CDN, and analytics and widgets call other companies’ servers: they only add noise."
            />
          )}
        </div>
      )}
    </Modal>
  );
}

const opsKey = (ids: string[]) => [...ids].sort().join('\n');

function DraftPreview({ draft, picked, setPicked }: { draft: ImportDraft; picked: Set<string> | null; setPicked: (s: Set<string>) => void }) {
  if (draft.kind === 'script') return <ScriptPreview draft={draft} />;
  const steps = draft.config.scenarios.flatMap((s) => s.flow);
  const flat = steps.flatMap((s) => (s.kind === 'group' ? s.steps.map((x) => ({ ...x, group: s.name })) : [{ ...s, group: '' }]));
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
        <div className="text-[13px] font-medium text-zinc-100">{draft.name}</div>
        <div className="mt-0.5 text-xs text-zinc-500">{draft.description}</div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
          <Badge tone="accent">{pluralize(draft.steps, 'request')}</Badge>
          {draft.config.baseUrl && <span className="font-mono">{draft.config.baseUrl}</span>}
          {Object.keys(draft.config.variables).length > 0 && <span>{pluralize(Object.keys(draft.config.variables).length, 'variable')}</span>}
          {draft.secretNames && draft.secretNames.length > 0 && <span>{pluralize(draft.secretNames.length, 'secret')} to fill in</span>}
        </div>
      </div>
      <Warnings warnings={draft.warnings} />
      {draft.operations && picked ? (
        <div>
          <div className="mb-2 flex items-center justify-between text-xs text-zinc-500">
            <span>
              {picked.size} of {draft.operations.length} operations
            </span>
            <span className="flex gap-2">
              <button type="button" className="cursor-pointer hover:text-zinc-200" onClick={() => setPicked(new Set(draft.operations!.map((o) => o.id)))}>
                All
              </button>
              <button type="button" className="cursor-pointer hover:text-zinc-200" onClick={() => setPicked(new Set(draft.operations!.filter((o) => o.method === 'GET').map((o) => o.id)))}>
                Reads only
              </button>
              <button type="button" className="cursor-pointer hover:text-zinc-200" onClick={() => setPicked(new Set())}>
                None
              </button>
            </span>
          </div>
          <div className="max-h-72 overflow-y-auto rounded-lg border border-zinc-800">
            {draft.operations.map((o) => (
              <label key={o.id} className="flex cursor-pointer items-center gap-3 border-b border-zinc-800/60 px-3 py-1.5 last:border-b-0 hover:bg-zinc-900/60">
                <Checkbox
                  checked={picked.has(o.id)}
                  onChange={(v) => {
                    const next = new Set(picked);
                    if (v) next.add(o.id);
                    else next.delete(o.id);
                    setPicked(next);
                  }}
                />
                <span className="w-14 shrink-0">
                  <MethodBadge method={o.method} />
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200">{o.path}</span>
                <span className="hidden max-w-48 truncate text-xs text-zinc-500 sm:block">{o.summary}</span>
                {o.tag && <span className="hidden text-[11px] text-zinc-600 md:block">#{o.tag}</span>}
              </label>
            ))}
          </div>
        </div>
      ) : (
        <div className="max-h-72 overflow-y-auto rounded-lg border border-zinc-800">
          {flat.slice(0, 200).map((s, i) => (
            <div key={`${s.id}-${i}`} className="flex items-center gap-3 border-b border-zinc-800/60 px-3 py-1.5 text-xs last:border-b-0">
              <span className="w-14 shrink-0">
                <MethodBadge method={s.kind === 'http' ? s.method : s.kind === 'ws' ? 'WS' : s.kind === 'browser' ? 'PAGE' : s.kind.toUpperCase()} />
              </span>
              <span className="min-w-0 flex-1 truncate text-zinc-200">{s.name}</span>
              {'url' in s && <span className={clsx('hidden max-w-64 truncate font-mono text-zinc-500 sm:block')}>{s.url}</span>}
              {s.group && <span className="text-[11px] text-zinc-600">{s.group}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Warnings({ warnings }: { warnings: string[] }) {
  if (!warnings.length) return null;
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-200/90">
      {warnings.map((w, i) => (
        <div key={i} className="flex gap-2">
          <TriangleAlert className="mt-px size-3.5 shrink-0 text-amber-400" />
          {w}
        </div>
      ))}
    </div>
  );
}

function ScriptPreview({ draft }: { draft: ImportDraft }) {
  const { scenarios, thresholds } = draft.config;
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
        <div className="text-[13px] font-medium text-zinc-100">{draft.name}</div>
        {draft.description && <div className="mt-0.5 text-xs text-zinc-500">{draft.description}</div>}
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
          <Badge tone="accent" icon={<Code2 />}>
            k6 script
          </Badge>
          <span>{pluralize(scenarios.length, 'scenario')}</span>
          <span>{pluralize(thresholds.length, 'threshold')}</span>
          <span>{pluralize(draft.steps, 'request call')}</span>
        </div>
      </div>
      <Warnings warnings={draft.warnings} />
      <div className="overflow-hidden rounded-lg border border-zinc-800">
        {scenarios.map((s) => (
          <div key={s.name} className="flex items-center gap-3 border-b border-zinc-800/60 px-3 py-1.5 text-xs last:border-b-0">
            <span className="min-w-0 flex-1 truncate font-mono text-zinc-200">{s.name}</span>
            <span className="text-zinc-500">{EXECUTOR_META[s.executor.type].label}</span>
            <span className="tabular w-20 text-right text-zinc-400">{pluralize(maxVusOf(s.executor), 'VU')}</span>
            {s.exec && s.exec !== 'default' && <span className="font-mono text-[11px] text-zinc-600">{s.exec}()</span>}
          </div>
        ))}
      </div>
      <div className="max-h-56 overflow-y-auto rounded-lg">
        <CodeBlock code={draft.config.script ?? ''} />
      </div>
    </div>
  );
}
