import clsx from 'clsx';
import {
  Bot,
  Check,
  CircleAlert,
  Cpu,
  Gauge,
  Lock,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  Undo2,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  AI_FEATURES,
  AI_FEATURE_LABELS,
  DEMO_PROVIDER_ID,
  type AiProviderInfo,
  type AiProviderInput,
  type AiProviderOptions,
  type AiProviderTestResult,
  type AiSettings,
  type AiSettingsView,
  type AutoInvestigate,
} from '@shared/assistant';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { Field, Input, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatMs, relativeTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { aiApi, useAiSettings, type ProviderDraft } from './api';
import { AssistantNav, ProviderBadge, SectionLabel } from './util';

export function SettingsPage() {
  useDocumentTitle('Settings · Assistant');
  const admin = useCan('admin');
  const q = useAiSettings(admin);
  return (
    <div>
      <PageHeader
        icon={<Sparkles />}
        title="Assistant settings"
        description="Connect your own models, choose which one answers each feature, and set the guardrails."
        className="mb-4"
      />
      <AssistantNav />
      {!admin ? (
        <EmptyState icon={<Lock />} title="Admins only" description="Ask an admin to connect a model or change the assistant's settings." />
      ) : q.isLoading ? (
        <LoadingState />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <SettingsBody view={q.data} />
      )}
    </div>
  );
}

const sameSettings = (a: AiSettings, b: AiSettings) => JSON.stringify(a) === JSON.stringify(b);

function SettingsBody({ view }: { view: AiSettingsView }) {
  const [draft, setDraft] = useState<AiSettings>(view.settings);
  const [editing, setEditing] = useState<AiProviderInfo | 'new' | null>(null);
  useEffect(() => setDraft(view.settings), [view.settings]);
  const dirty = !sameSettings(draft, view.settings);
  const set = <K extends keyof AiSettings>(k: K, v: AiSettings[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const save = useAction(() => aiApi.saveSettings(draft), { invalidate: ['assistant'], success: 'Assistant settings saved' });
  const enabledProviders = view.providers.filter((p) => p.enabled);
  const fallback = enabledProviders.find((p) => p.isDefault) ?? enabledProviders[0] ?? null;

  return (
    <div className="flex flex-col gap-4 pb-20">
      <SectionCard
        title="Assistant"
        icon={<Bot />}
        description="Chat, investigations, natural-language queries, summaries and the MCP server."
        actions={<Toggle checked={draft.enabled} onChange={(v) => set('enabled', v)} label={draft.enabled ? 'On' : 'Off'} />}
      >
        {draft.enabled ? (
          <p className="text-[12.5px] text-zinc-400">
            Everyone can use the assistant. It acts with each person's own role: viewers can ask questions, responders can also acknowledge alerts and write notes, and every
            change it proposes waits for a click.
          </p>
        ) : (
          <p className="text-[12.5px] text-amber-300/90">The assistant is off for everyone. Chat, investigations, Ask AI and the MCP server return errors until you turn it back on.</p>
        )}
      </SectionCard>

      <SectionCard
        title="Models"
        icon={<Cpu />}
        description="Any OpenAI-compatible endpoint (OpenAI, Azure OpenAI, Ollama, vLLM, OpenRouter, Groq…) or Anthropic. Keys are encrypted at rest."
        actions={
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
            Add model
          </Button>
        }
        bodyClassName="p-0"
      >
        <ul className="divide-y divide-white/[0.06]">
          {view.providers.map((p) => (
            <ProviderRow key={p.id} p={p} onEdit={() => setEditing(p)} />
          ))}
          <li className="flex items-start gap-3 px-4 py-3">
            <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-md bg-accent-500/10 text-accent-300">
              <Sparkles className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium text-zinc-100">{view.builtin.name}</span>
                <Badge tone="neutral">Built in</Badge>
                {!fallback && <Badge tone="accent">In use</Badge>}
              </div>
              <p className="mt-0.5 text-[12px] text-zinc-500">
                Deterministic and offline: it runs the same tools and cites the same data, with templated answers. It answers whenever no model is connected, and it's free.
              </p>
            </div>
          </li>
        </ul>
      </SectionCard>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <SectionCard title="Routing" icon={<Workflow />} description="Which model answers each feature.">
          <div className="flex flex-col gap-3">
            {AI_FEATURES.map((f) => (
              <div key={f} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] items-center gap-3">
                <span className="text-[13px] text-zinc-300">{AI_FEATURE_LABELS[f]}</span>
                <Select
                  inputSize="sm"
                  aria-label={AI_FEATURE_LABELS[f]}
                  value={draft.features[f] ?? ''}
                  onChange={(e) => set('features', { ...draft.features, [f]: e.target.value || null })}
                  options={[
                    { value: '', label: `Default (${fallback ? fallback.name : view.builtin.name})` },
                    ...view.providers.map((p) => ({ value: p.id, label: `${p.name} · ${p.model}${p.enabled ? '' : ' (off)'}` })),
                    { value: DEMO_PROVIDER_ID, label: view.builtin.name },
                  ]}
                />
              </div>
            ))}
            <p className="text-[12px] text-zinc-500">
              Default is the model marked default, or the first one that's on. A model that's turned off falls back to the default. Admins can also compare models with{' '}
              <Link to="/assistant/evals" className="text-zinc-300 hover:text-zinc-50">
                evals
              </Link>
              .
            </p>
          </div>
        </SectionCard>

        <SectionCard title="Guardrails" icon={<ShieldCheck />} description="What leaves Opsvorn, and how much the assistant can spend.">
          <div className="flex flex-col gap-4">
            <Toggle
              checked={draft.redact}
              onChange={(v) => set('redact', v)}
              label="Redact secrets and personal data"
              description="Masks tokens, keys, passwords, emails, card numbers and IP addresses in tool results before they're sent to a connected model."
            />
            <div className="grid grid-cols-2 gap-3">
              <Field label="Tool steps per answer" hint="1 to 12. More steps, deeper answers, more tokens.">
                <NumberInput value={draft.maxSteps} onChange={(v) => set('maxSteps', Math.min(12, Math.max(1, v ?? 6)))} min={1} max={12} />
              </Field>
              <Field label="Daily tokens per person" hint="Blank for no limit.">
                <NumberInput
                  value={draft.dailyTokenLimit}
                  onChange={(v) => set('dailyTokenLimit', v == null ? null : Math.max(1000, Math.round(v)))}
                  min={1000}
                  step={10000}
                  placeholder="Unlimited"
                  suffix="tokens"
                />
              </Field>
            </div>
          </div>
        </SectionCard>

        <SectionCard title="Automatic investigations" icon={<Zap />} description="Investigate new alerts the moment they fire.">
          <div className="flex flex-col gap-3">
            <SegmentedControl<AutoInvestigate>
              value={draft.autoInvestigate}
              onChange={(v) => set('autoInvestigate', v)}
              options={[
                { value: 'off', label: 'Off' },
                { value: 'critical', label: 'Critical alerts' },
                { value: 'high', label: 'High and critical' },
              ]}
            />
            <p className="text-[12.5px] text-zinc-400">
              {draft.autoInvestigate === 'off'
                ? 'Responders start investigations from an alert or incident.'
                : `Every new ${draft.autoInvestigate === 'critical' ? 'critical' : 'high or critical'} alert is investigated within a minute, and the findings are posted to its timeline before anyone opens it.`}{' '}
              Paging still goes through your{' '}
              <Link to="/channels" className="text-zinc-300 hover:text-zinc-50">
                notification channels
              </Link>{' '}
              and escalation policies.
            </p>
          </div>
        </SectionCard>

        <SectionCard
          title="MCP server"
          icon={<Plug />}
          description="Let VS Code, Claude, Cursor and other agents use Opsvorn's tools."
          actions={
            <Link to="/assistant/mcp" className="text-[12px] text-zinc-400 hover:text-zinc-200">
              Connect a client →
            </Link>
          }
        >
          <div className="flex flex-col gap-3">
            <Toggle checked={draft.mcpEnabled} onChange={(v) => set('mcpEnabled', v)} label="Serve MCP at /mcp" description="Clients authenticate with personal API keys and get that key's role." />
            <Toggle
              checked={draft.mcpWrites}
              disabled={!draft.mcpEnabled}
              onChange={(v) => set('mcpWrites', v)}
              label="Allow write tools"
              description="Acknowledge alerts, add notes, create monitors and notebooks. Off: MCP clients can only read."
            />
          </div>
        </SectionCard>
      </div>

      <SectionCard title="Instructions" icon={<Gauge />} description="Added to every conversation, for example your naming conventions, runbook links or the tone you want.">
        <Textarea
          rows={5}
          maxLength={4000}
          value={draft.instructions}
          onChange={(e) => set('instructions', e.target.value)}
          placeholder={'Services are named <team>-<service>. Production is env:prod.\nLink runbooks from https://wiki.example.com/runbooks when you suggest a fix.'}
        />
        <div className="mt-1 text-right text-[11px] text-zinc-600 tabular-nums">{draft.instructions.length}/4000</div>
      </SectionCard>

      {dirty && (
        <div data-bottom-bar className="sticky bottom-4 z-10 mx-auto flex w-full max-w-xl items-center gap-3 rounded-xl border border-white/10 bg-zinc-900/95 px-4 py-2.5 shadow-2xl shadow-black/50 backdrop-blur">
          <span className="text-[13px] text-zinc-300">You have unsaved changes</span>
          <div className="ml-auto flex gap-2">
            <Button size="sm" variant="ghost" icon={<Undo2 />} onClick={() => setDraft(view.settings)} disabled={save.isPending}>
              Discard
            </Button>
            <Button size="sm" variant="primary" icon={<Save />} loading={save.isPending} onClick={() => save.mutate()}>
              Save changes
            </Button>
          </div>
        </div>
      )}

      {editing && <ProviderModal initial={editing === 'new' ? null : editing} first={view.providers.length === 0} onClose={() => setEditing(null)} />}
    </div>
  );
}

function ProviderRow({ p, onEdit }: { p: AiProviderInfo; onEdit: () => void }) {
  const [result, setResult] = useState<AiProviderTestResult | null>(null);
  const test = useAction(() => aiApi.testProvider(p.id), { silent: true, invalidate: ['assistant'], onSuccess: setResult });
  const toggle = useAction((enabled: boolean) => aiApi.updateProvider(p.id, { enabled }), {
    invalidate: ['assistant'],
    success: (_d, on) => `${p.name} turned ${on ? 'on' : 'off'}`,
  });
  const makeDefault = useAction(() => aiApi.updateProvider(p.id, { isDefault: true }), { invalidate: ['assistant'], success: `${p.name} is the default model` });
  const remove = useAction(() => aiApi.deleteProvider(p.id), { invalidate: ['assistant'], success: `${p.name} removed` });
  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-3">
        <div className={clsx('mt-0.5 grid size-8 shrink-0 place-items-center rounded-md', p.enabled ? 'bg-sky-500/10 text-sky-300' : 'bg-white/[0.04] text-zinc-600')}>
          <Cpu className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={clsx('text-[13px] font-medium', p.enabled ? 'text-zinc-100' : 'text-zinc-500')}>{p.name}</span>
            <ProviderBadge provider={{ id: p.id, name: p.kind === 'anthropic' ? 'Anthropic' : 'OpenAI-compatible', kind: p.kind, model: p.model }} />
            {p.isDefault && (
              <Badge tone="accent" icon={<Star />}>
                Default
              </Badge>
            )}
            {!p.enabled && <Badge tone="neutral">Off</Badge>}
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-zinc-500">
            <span className="font-mono">{hostOf(p.baseUrl)}</span>
            <span>{p.hasKey ? `Key ${p.apiKey}` : 'No key'}</span>
            {p.options.apiVersion && <span>api-version {p.options.apiVersion}</span>}
            <span>{p.lastUsedAt ? `Used ${relativeTime(p.lastUsedAt)}` : 'Not used yet'}</span>
          </div>
          {p.lastError && !result && (
            <div className="mt-1.5 flex items-start gap-1.5 text-[12px] text-rose-300">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span className="line-clamp-2 break-all">Last error: {p.lastError}</span>
            </div>
          )}
          {result && <TestResult result={result} onDismiss={() => setResult(null)} />}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="secondary" icon={<RefreshCw />} loading={test.isPending} onClick={() => test.mutate()}>
            Test
          </Button>
          {!p.isDefault && p.enabled && (
            <Button size="xs" variant="ghost" icon={<Star />} loading={makeDefault.isPending} onClick={() => makeDefault.mutate()}>
              Make default
            </Button>
          )}
          <Toggle size="sm" checked={p.enabled} onChange={(v) => toggle.mutate(v)} disabled={toggle.isPending} />
          <IconButton label={`Edit ${p.name}`} onClick={onEdit}>
            <Pencil />
          </IconButton>
          <IconButton
            label={`Remove ${p.name}`}
            onClick={async () => {
              if (await confirmDialog({ title: `Remove ${p.name}?`, message: 'Features routed to it fall back to the default model. Its usage history is kept.', confirmLabel: 'Remove' }))
                remove.mutate();
            }}
          >
            <Trash2 />
          </IconButton>
        </div>
      </div>
    </li>
  );
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname !== '/' ? u.pathname : '');
  } catch {
    return url;
  }
}

function TestResult({ result, onDismiss }: { result: AiProviderTestResult; onDismiss?: () => void }) {
  return (
    <div
      className={clsx(
        'mt-2 flex items-start gap-2 rounded-md border px-2.5 py-2 text-[12px]',
        result.ok ? 'border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-200' : 'border-rose-500/25 bg-rose-500/[0.06] text-rose-200',
      )}
    >
      {result.ok ? <Check className="mt-0.5 size-3.5 shrink-0" /> : <CircleAlert className="mt-0.5 size-3.5 shrink-0" />}
      <div className="min-w-0 flex-1">
        {result.ok ? (
          <>
            <div>
              Connected to <span className="font-mono">{result.model}</span> in {formatMs(result.latencyMs)}.{' '}
              {result.toolUse ? 'Tool calling works.' : <span className="text-amber-200">It answered but didn't call the test tool, so investigations may be shallow.</span>}
            </div>
            {result.reply && <div className="mt-0.5 truncate text-emerald-200/70">“{result.reply}”</div>}
          </>
        ) : (
          <div className="break-words">{result.error ?? 'The test failed.'}</div>
        )}
      </div>
      {onDismiss && (
        <button type="button" onClick={onDismiss} className="text-current/70 hover:text-current" aria-label="Dismiss">
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}

type Kind = AiProviderInput['kind'];

interface Preset {
  label: string;
  kind: Kind;
  baseUrl: string;
  apiVersion?: string;
  keyless?: boolean;
}

const PRESETS: Preset[] = [
  { label: 'OpenAI', kind: 'openai', baseUrl: '' },
  { label: 'Anthropic', kind: 'anthropic', baseUrl: '' },
  { label: 'Azure OpenAI', kind: 'openai', baseUrl: 'https://RESOURCE.openai.azure.com/openai/deployments/DEPLOYMENT', apiVersion: '2024-10-21' },
  { label: 'Ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1', keyless: true },
  { label: 'vLLM / LM Studio', kind: 'openai', baseUrl: 'http://localhost:1234/v1', keyless: true },
  { label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  { label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1' },
  { label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1' },
];

const DEFAULT_URL: Record<Kind, string> = { openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com' };

function ProviderModal({ initial, first, onClose }: { initial: AiProviderInfo | null; first: boolean; onClose: () => void }) {
  const editing = Boolean(initial);
  const [kind, setKind] = useState<Kind>(initial?.kind === 'anthropic' ? 'anthropic' : 'openai');
  const [name, setName] = useState(initial?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(initial && initial.baseUrl !== DEFAULT_URL[initial.kind as Kind] ? initial.baseUrl : '');
  const [model, setModel] = useState(initial?.model ?? '');
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [opts, setOpts] = useState<AiProviderOptions>(initial?.options ?? {});
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [isDefault, setIsDefault] = useState(initial?.isDefault ?? first);
  const [preset, setPreset] = useState<string>(initial ? '' : 'OpenAI');
  const [models, setModels] = useState<{ list: string[]; error: string | null } | null>(null);
  const [result, setResult] = useState<AiProviderTestResult | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const azure = /\.openai\.azure\.com/i.test(baseUrl) || Boolean(opts.apiVersion);

  const apiKey = key.trim() ? key.trim() : clearKey ? '' : undefined;
  const options: AiProviderOptions = {
    temperature: opts.temperature ?? null,
    maxTokens: opts.maxTokens ?? null,
    apiVersion: opts.apiVersion?.trim() || null,
    timeoutMs: opts.timeoutMs ?? null,
    inputPerMtok: opts.inputPerMtok ?? null,
    outputPerMtok: opts.outputPerMtok ?? null,
  };
  const draft: ProviderDraft = { id: initial?.id, name: name.trim(), kind, baseUrl: baseUrl.trim() || null, model: model.trim(), options, ...(apiKey !== undefined ? { apiKey } : {}) };

  const loadModels = useAction(() => aiApi.models(draft), { silent: true, onSuccess: (r) => setModels({ list: r.models, error: r.error }) });
  const test = useAction(() => aiApi.testDraft(draft), { silent: true, onSuccess: setResult, onError: (e) => setResult({ ok: false, model, latencyMs: 0, reply: null, toolUse: false, error: errorMessage(e) }) });
  const save = useAction(
    () => {
      const body: AiProviderInput = { name: name.trim(), kind, baseUrl: baseUrl.trim() || null, model: model.trim(), options, enabled, isDefault, ...(apiKey !== undefined ? { apiKey } : {}) };
      return initial ? aiApi.updateProvider(initial.id, body) : aiApi.createProvider(body);
    },
    { invalidate: ['assistant'], success: (p) => `${p.name} saved`, onSuccess: onClose },
  );

  const applyPreset = (p: Preset) => {
    setPreset(p.label);
    setKind(p.kind);
    setBaseUrl(p.baseUrl);
    setOpts((o) => ({ ...o, apiVersion: p.apiVersion ?? null }));
    if (!name.trim() || PRESETS.some((x) => x.label === name.trim())) setName(p.label);
    setModels(null);
    setResult(null);
  };

  const visibleModels = useMemo(() => {
    if (!models) return [];
    const t = model.trim().toLowerCase();
    const list = t && !models.list.includes(model.trim()) ? models.list.filter((m) => m.toLowerCase().includes(t)) : models.list;
    return list.slice(0, 40);
  }, [models, model]);

  const nameError = showErrors && !name.trim() ? 'Give it a name' : undefined;
  const modelError = showErrors && !model.trim() ? 'Pick a model' : undefined;
  const submit = () => {
    setShowErrors(true);
    if (name.trim() && model.trim()) save.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={editing ? `Edit ${initial!.name}` : 'Add a model'}
      description="Bring your own model. Opsvorn sends requests straight to its endpoint and nowhere else."
      footer={
        <>
          <Button variant="secondary" icon={<RefreshCw />} loading={test.isPending} onClick={() => (model.trim() ? test.mutate() : setShowErrors(true))} className="mr-auto">
            Test connection
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            {editing ? 'Save' : 'Add model'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {!editing && (
          <div>
            <SectionLabel>Start from</SectionLabel>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => applyPreset(p)}
                  className={clsx(
                    'rounded-md border px-2.5 py-1 text-[12px] transition-colors',
                    preset === p.label ? 'border-accent-500/50 bg-accent-500/10 text-accent-200' : 'border-white/10 text-zinc-400 hover:border-white/20 hover:text-zinc-200',
                  )}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Name" required error={nameError}>
            <Input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="Team OpenAI" autoFocus={editing} />
          </Field>
          <Field label="API">
            <SegmentedControl<Kind>
              value={kind}
              onChange={(k) => {
                setKind(k);
                setModels(null);
                setResult(null);
              }}
              options={[
                { value: 'openai', label: 'OpenAI-compatible' },
                { value: 'anthropic', label: 'Anthropic' },
              ]}
            />
          </Field>
        </div>
        <Field label="Base URL" hint={`Blank uses ${DEFAULT_URL[kind]}.`}>
          <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={DEFAULT_URL[kind]} mono />
        </Field>
        <div className={clsx('grid gap-3', azure ? 'grid-cols-[1fr_11rem]' : 'grid-cols-1')}>
          <Field
            label="API key"
            hint={
              initial?.hasKey && !clearKey
                ? `Blank keeps the saved key (${initial.apiKey}).`
                : PRESETS.find((p) => p.label === preset)?.keyless
                  ? 'Local servers usually need no key.'
                  : 'Stored encrypted. Never shown again.'
            }
            aside={
              initial?.hasKey && !key ? (
                <button type="button" className="text-[11.5px] text-zinc-500 hover:text-zinc-300" onClick={() => setClearKey((c) => !c)}>
                  {clearKey ? 'Keep saved key' : 'Remove saved key'}
                </button>
              ) : undefined
            }
          >
            <Input
              type="password"
              autoComplete="off"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder={initial?.hasKey && !clearKey ? initial.apiKey : kind === 'anthropic' ? 'sk-ant-…' : 'sk-…'}
              mono
            />
          </Field>
          {azure && (
            <Field label="api-version" hint="Azure OpenAI only.">
              <Input value={opts.apiVersion ?? ''} onChange={(e) => setOpts((o) => ({ ...o, apiVersion: e.target.value }))} placeholder="2024-10-21" mono />
            </Field>
          )}
        </div>
        <Field
          label="Model"
          required
          error={modelError}
          aside={
            <button
              type="button"
              className="inline-flex items-center gap-1 text-[11.5px] text-zinc-400 hover:text-zinc-200 disabled:opacity-50"
              onClick={() => loadModels.mutate()}
              disabled={loadModels.isPending}
            >
              <RefreshCw className={clsx('size-3', loadModels.isPending && 'animate-spin')} />
              {models ? 'Reload models' : 'Load models'}
            </button>
          }
          hint={azure ? 'For Azure, the deployment name.' : undefined}
        >
          <Input value={model} maxLength={200} onChange={(e) => setModel(e.target.value)} placeholder={kind === 'anthropic' ? 'claude-…' : 'gpt-…, llama3.1, mistral-large…'} mono />
        </Field>
        {models &&
          (models.error ? (
            <p className="-mt-2 text-[12px] text-rose-300">Couldn't list models: {models.error}</p>
          ) : models.list.length === 0 ? (
            <p className="-mt-2 text-[12px] text-zinc-500">The endpoint listed no models. Type the model id.</p>
          ) : (
            <div className="-mt-2">
              <div className="mb-1 text-[11.5px] text-zinc-500">
                {pluralize(models.list.length, 'model')}{visibleModels.length < models.list.length ? `, ${visibleModels.length} shown` : ''}
              </div>
              <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto">
                {visibleModels.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setModel(m)}
                    className={clsx(
                      'rounded border px-1.5 py-0.5 font-mono text-[11.5px]',
                      m === model.trim() ? 'border-accent-500/50 bg-accent-500/10 text-accent-200' : 'border-white/10 text-zinc-400 hover:border-white/20 hover:text-zinc-200',
                    )}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          ))}
        {result && <TestResult result={result} />}
        <details className="group rounded-lg border border-white/[0.06] px-3 py-2">
          <summary className="cursor-pointer text-[12.5px] text-zinc-400 select-none group-open:mb-3">Advanced: sampling, timeout and prices</summary>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Field label="Temperature" hint="0 to 2">
              <NumberInput value={opts.temperature ?? null} onChange={(v) => setOpts((o) => ({ ...o, temperature: v }))} min={0} max={2} step={0.1} placeholder="Model default" />
            </Field>
            <Field label="Max output tokens">
              <NumberInput value={opts.maxTokens ?? null} onChange={(v) => setOpts((o) => ({ ...o, maxTokens: v }))} min={16} max={200000} step={256} placeholder="Model default" />
            </Field>
            <Field label="Timeout">
              <NumberInput
                value={opts.timeoutMs == null ? null : opts.timeoutMs / 1000}
                onChange={(v) => setOpts((o) => ({ ...o, timeoutMs: v == null ? null : Math.round(v * 1000) }))}
                min={1}
                max={600}
                suffix="s"
                placeholder="90"
              />
            </Field>
            <Field label="Input price" hint="USD per million tokens">
              <NumberInput value={opts.inputPerMtok ?? null} onChange={(v) => setOpts((o) => ({ ...o, inputPerMtok: v }))} min={0} step={0.05} placeholder="Price book" />
            </Field>
            <Field label="Output price" hint="USD per million tokens">
              <NumberInput value={opts.outputPerMtok ?? null} onChange={(v) => setOpts((o) => ({ ...o, outputPerMtok: v }))} min={0} step={0.05} placeholder="Price book" />
            </Field>
          </div>
        </details>
        <div className="flex flex-wrap gap-x-6 gap-y-3">
          <Toggle checked={enabled} onChange={setEnabled} label="On" description="Available for routing." />
          <Toggle checked={isDefault} onChange={setIsDefault} label="Default model" description="Answers every feature that isn't routed elsewhere." />
        </div>
      </form>
    </Modal>
  );
}
