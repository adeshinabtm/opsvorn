import { clsx } from 'clsx';
import { Archive, ClipboardCheck, FileText, Info, RotateCcw, ShieldCheck, Tag } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { DEFAULT_LLM_SETTINGS, LLM_CONTENT_BYTES_LIMITS, LLM_FLAG_INFO, LLM_FLAGS, type LlmFlag, type LlmRedactionMode, type LlmSettings } from '@shared/llm';
import { CodeBlock, ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { NumberInput, Toggle } from '../../components/form';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { useTelemetryRetention } from '../data-sources/api';
import { llmApi, useLlmSettings, useLlmSetup } from './api';
import { flagIcon, flagTone, LlmNav } from './util';

const KB = 1024;
const [MIN_KB, MAX_KB] = LLM_CONTENT_BYTES_LIMITS.map((b) => Math.round(b / KB)) as [number, number];

const CATEGORIES = [
  { key: 'reliability', title: 'Reliability' },
  { key: 'quality', title: 'Answer quality' },
  { key: 'performance', title: 'Latency and cost' },
  { key: 'security', title: 'Security and privacy' },
] as const;

const REDACTION: Array<{ value: LlmRedactionMode; label: string; description: string }> = [
  { value: 'flag', label: 'Flag only', description: 'Store content as received. Secrets and PII are detected and flagged, never masked.' },
  { value: 'redact_secrets', label: 'Mask secrets', description: 'API keys, tokens and private keys are masked before anything is stored. PII is flagged.' },
  { value: 'redact_all', label: 'Mask secrets and PII', description: 'Also masks email addresses, phone numbers, card numbers, SSNs and IBANs.' },
];

const TONE_TEXT: Record<string, string> = { rose: 'text-rose-300', amber: 'text-amber-300', sky: 'text-sky-300', violet: 'text-violet-300' };

export default function Settings() {
  useDocumentTitle('LLM Observability · Settings');
  const q = useLlmSettings();
  if (q.isLoading || q.error || !q.data)
    return (
      <Shell>
        <Card>{q.isLoading ? <LoadingState /> : <ErrorState error={q.error} onRetry={() => void q.refetch()} />}</Card>
      </Shell>
    );
  // Remount when the saved settings change so the draft starts from them.
  return <SettingsForm key={JSON.stringify(q.data)} saved={q.data} />;
}

function Shell({ actions, children }: { actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <PageHeader
        title="Settings"
        description="What Opsvorn keeps from LLM spans, how it is redacted and which checks run when spans arrive."
        actions={actions}
      />
      <LlmNav />
      {children}
    </>
  );
}

const sameChecks = (a: LlmFlag[], b: LlmFlag[]) => a.length === b.length && a.every((f) => b.includes(f));

function SettingsForm({ saved }: { saved: LlmSettings }) {
  const admin = useCan('admin');
  const [draft, setDraft] = useState<LlmSettings>(saved);
  const [kb, setKb] = useState<number | null>(Math.round(saved.maxContentBytes / KB));
  const set = <K extends keyof LlmSettings>(k: K, v: LlmSettings[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const kbError = kb === null || !Number.isInteger(kb) || kb < MIN_KB || kb > MAX_KB ? `Between ${MIN_KB} and ${MAX_KB} KB` : null;
  const expensiveError = draft.expensiveUsd !== null && !(draft.expensiveUsd > 0) ? 'Enter an amount above $0, or leave empty' : null;
  const maxContentBytes = kb === Math.round(saved.maxContentBytes / KB) ? saved.maxContentBytes : (kb ?? 0) * KB;
  const patch: Partial<LlmSettings> = {};
  if (draft.captureContent !== saved.captureContent) patch.captureContent = draft.captureContent;
  if (maxContentBytes !== saved.maxContentBytes) patch.maxContentBytes = maxContentBytes;
  if (draft.redactionMode !== saved.redactionMode) patch.redactionMode = draft.redactionMode;
  if (!sameChecks(draft.disabledChecks, saved.disabledChecks)) patch.disabledChecks = draft.disabledChecks;
  if (draft.expensiveUsd !== saved.expensiveUsd) patch.expensiveUsd = draft.expensiveUsd;
  const dirty = Object.keys(patch).length > 0;
  const valid = !kbError && !expensiveError;
  const isDefault =
    draft.captureContent === DEFAULT_LLM_SETTINGS.captureContent &&
    maxContentBytes === DEFAULT_LLM_SETTINGS.maxContentBytes &&
    draft.redactionMode === DEFAULT_LLM_SETTINGS.redactionMode &&
    sameChecks(draft.disabledChecks, DEFAULT_LLM_SETTINGS.disabledChecks) &&
    draft.expensiveUsd === DEFAULT_LLM_SETTINGS.expensiveUsd;
  const save = useAction(() => llmApi.saveSettings(patch), { invalidate: [['llm', 'settings']], success: 'LLM settings saved' });
  const toggleCheck = (flag: LlmFlag, on: boolean) =>
    set('disabledChecks', on ? draft.disabledChecks.filter((f) => f !== flag) : [...draft.disabledChecks.filter((f) => f !== flag), flag]);

  return (
    <Shell
      actions={
        admin && (
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<RotateCcw />}
              disabled={isDefault}
              onClick={() => {
                setDraft(DEFAULT_LLM_SETTINGS);
                setKb(Math.round(DEFAULT_LLM_SETTINGS.maxContentBytes / KB));
              }}
            >
              Reset to defaults
            </Button>
            {dirty && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setDraft(saved);
                  setKb(Math.round(saved.maxContentBytes / KB));
                }}
              >
                Discard
              </Button>
            )}
            <Button size="sm" variant="primary" disabled={!dirty || !valid} loading={save.isPending} onClick={() => save.mutate()}>
              Save changes
            </Button>
          </>
        )
      }
    >
      {!admin && (
        <p className="mb-4 flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">
          <Info className="size-3.5 shrink-0" />
          Only admins can change these settings.
        </p>
      )}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <div className="space-y-4">
          <SectionCard
            icon={<FileText />}
            title="Prompt and completion content"
            description="Applies to spans received after saving, including their copy in APM traces."
            bodyClassName="divide-y divide-zinc-800/70"
          >
            <div className="px-4 py-3.5">
              <Toggle
                checked={draft.captureContent}
                onChange={(v) => set('captureContent', v)}
                disabled={!admin}
                label={<Dirty dirty={draft.captureContent !== saved.captureContent}>Store prompts and completions</Dirty>}
                description="Off: messages, tool calls and retrieved documents are dropped as spans arrive. Tokens, cost, latency and checks still work; checks run before the content is dropped and keep no excerpts."
              />
            </div>
            <div className={clsx('grid grid-cols-1 gap-x-6 gap-y-2 px-4 py-3.5 md:grid-cols-[minmax(0,1fr)_11rem]', !draft.captureContent && 'opacity-50')}>
              <div>
                <label htmlFor="llm-max-content" className="text-sm font-medium text-zinc-100">
                  <Dirty dirty={maxContentBytes !== saved.maxContentBytes}>Content kept per span</Dirty>
                </label>
                <p className="text-xs text-zinc-500">
                  Short texts are kept whole; when a span is over the limit its longest texts are cut to fit and it is marked truncated. Checks scan each text
                  up to this size.
                </p>
              </div>
              <div className="flex flex-col gap-1">
                <NumberInput
                  id="llm-max-content"
                  value={kb}
                  onChange={setKb}
                  min={MIN_KB}
                  max={MAX_KB}
                  step={1}
                  suffix="KB"
                  inputSize="sm"
                  disabled={!admin || !draft.captureContent}
                />
                <span className={clsx('text-[11px]', kbError ? 'text-rose-400' : 'text-zinc-500')}>
                  {kbError ?? `${MIN_KB}–${MAX_KB} KB · default ${DEFAULT_LLM_SETTINGS.maxContentBytes / KB}`}
                </span>
              </div>
            </div>
            <fieldset className={clsx('px-4 py-3.5', !draft.captureContent && 'opacity-50')} disabled={!admin || !draft.captureContent}>
              <legend className="float-left mb-2 w-full text-sm font-medium text-zinc-100">
                <Dirty dirty={draft.redactionMode !== saved.redactionMode}>Redaction</Dirty>
              </legend>
              <div className="clear-both grid grid-cols-1 gap-2 md:grid-cols-3">
                {REDACTION.map((r) => (
                  <label
                    key={r.value}
                    className={clsx(
                      'flex cursor-pointer gap-2.5 rounded-lg border p-3 transition-colors has-[:disabled]:cursor-not-allowed has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent-500/60',
                      draft.redactionMode === r.value ? 'border-accent-500/50 bg-accent-500/[0.07]' : 'border-zinc-800 hover:border-zinc-700',
                    )}
                  >
                    <input
                      type="radio"
                      name="llm-redaction"
                      value={r.value}
                      checked={draft.redactionMode === r.value}
                      onChange={() => set('redactionMode', r.value)}
                      className="mt-0.5 accent-accent-500"
                    />
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium text-zinc-100">
                        {r.label}
                        {r.value === DEFAULT_LLM_SETTINGS.redactionMode && <span className="ml-1.5 text-[11px] font-normal text-zinc-500">default</span>}
                      </span>
                      <span className="mt-0.5 block text-xs text-zinc-500">{r.description}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          </SectionCard>

          <SectionCard
            icon={<ShieldCheck />}
            title="Checks"
            description="Built-in checks run on every span as it arrives and flag it. Turning one off stops new flags; existing flags stay."
            bodyClassName="divide-y divide-zinc-800/70"
          >
            {CATEGORIES.map((c) => (
              <div key={c.key} className="px-4 py-3">
                <h4 className="mb-2 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{c.title}</h4>
                <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2">
                  {LLM_FLAGS.filter((f) => LLM_FLAG_INFO[f].category === c.key).map((flag) => {
                    const Icon = flagIcon(flag);
                    const on = !draft.disabledChecks.includes(flag);
                    const changed = on !== !saved.disabledChecks.includes(flag);
                    return (
                      <div key={flag} className="flex flex-col gap-2">
                        <Toggle
                          checked={on}
                          onChange={(v) => toggleCheck(flag, v)}
                          disabled={!admin}
                          size="sm"
                          label={
                            <span className="inline-flex items-center gap-1.5">
                              <Icon className={clsx('size-3.5', on ? TONE_TEXT[flagTone(flag)] : 'text-zinc-600')} aria-hidden />
                              <Dirty dirty={changed}>{LLM_FLAG_INFO[flag].label}</Dirty>
                            </span>
                          }
                          description={LLM_FLAG_INFO[flag].description}
                        />
                        {flag === 'expensive' && (
                          <div className={clsx('ml-10 flex flex-col gap-1', !on && 'opacity-50')}>
                            <label htmlFor="llm-expensive" className="text-xs text-zinc-400">
                              <Dirty dirty={draft.expensiveUsd !== saved.expensiveUsd}>Also flag any call above</Dirty>
                            </label>
                            <NumberInput
                              id="llm-expensive"
                              value={draft.expensiveUsd}
                              onChange={(v) => set('expensiveUsd', v)}
                              min={0}
                              step={0.01}
                              suffix="USD"
                              placeholder="Not set"
                              inputSize="sm"
                              className="w-44"
                              disabled={!admin || !on}
                            />
                            {expensiveError && <span className="text-[11px] text-rose-400">{expensiveError}</span>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </SectionCard>
        </div>

        <div className="space-y-4">
          <RetentionCard />
          <SectionCard icon={<Tag />} title="Prices" description="Costs come from an editable price list matched to each model.">
            <p className="text-xs text-zinc-400">
              Add negotiated or missing prices under{' '}
              <Link to="/llm/models" className="text-accent-300 hover:underline">
                Models & costs
              </Link>
              . A custom price wins over a cost reported by the instrumentation, which wins over a default price.
            </p>
          </SectionCard>
          <EvaluationsCard />
        </div>
      </div>
    </Shell>
  );
}

function Dirty({ dirty, children }: { dirty: boolean; children: ReactNode }) {
  return (
    <>
      {children}
      {dirty && <span className="ml-2 text-[11px] font-normal text-amber-300">unsaved</span>}
    </>
  );
}

function RetentionCard() {
  const q = useTelemetryRetention();
  const days = q.data?.retention.llmDays;
  return (
    <SectionCard
      icon={<Archive />}
      title="Retention"
      actions={
        <ButtonLink to="/data-sources/retention" size="xs" variant="ghost">
          Change
        </ButtonLink>
      }
    >
      <p className="text-xs text-zinc-400">
        {days === undefined ? (
          'Interactions, their content, checks and evaluations are deleted after the configured retention.'
        ) : (
          <>
            Interactions, their content, checks and evaluations are kept for <span className="font-medium text-zinc-100">{pluralize(days, 'day')}</span>. The underlying
            spans follow trace retention ({q.data ? pluralize(q.data.retention.spansDays, 'day') : '…'}).
          </>
        )}
      </p>
    </SectionCard>
  );
}

function EvaluationsCard() {
  const setup = useLlmSetup();
  const base = setup.data?.baseUrl ?? window.location.origin;
  const sample = `curl -X POST \\
  ${base}/api/v1/llm/evaluations \\
  -H "x-opsvorn-key: $OPSVORN_INGEST_KEY" \\
  -H "content-type: application/json" \\
  -d '{
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "spanId": "00f067aa0ba902b7",
    "label": "faithfulness",
    "metricType": "score",
    "value": 0.82,
    "tags": { "judge": "gpt-4o-mini" }
  }'`;
  return (
    <SectionCard
      icon={<ClipboardCheck />}
      title="Custom evaluations"
      description="Attach your own scores to any span: user feedback, LLM-as-a-judge results, task success."
    >
      <div className="space-y-3 text-xs text-zinc-400">
        <p>
          Send a <span className="font-mono text-zinc-300">score</span> (number), <span className="font-mono text-zinc-300">categorical</span> (text) or{' '}
          <span className="font-mono text-zinc-300">boolean</span> value with an ingest key, one at a time or up to 1,000 as{' '}
          <span className="font-mono text-zinc-300">{'{"evaluations": [...]}'}</span>. The latest value per label wins; they show on the span and in the
          overview.
        </p>
        <CodeBlock code={sample} label="curl" />
      </div>
    </SectionCard>
  );
}
