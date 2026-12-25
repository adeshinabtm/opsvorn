import type { DevtoolsIntegration, DevtoolsIntegrationConfig, DevtoolsProviderInfo, DevtoolsRecordKind, DevtoolsTestResult, SecretSource } from '@shared/devtools';
import clsx from 'clsx';
import { CircleCheck, CircleX, Plus, Send, ShieldCheck, X } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CodeBlock, CopyButton, CopyField } from '../../../components/data';
import { Checkbox, Field, FormGrid, Input, Select, TagInput, useTagDraft } from '../../../components/form';
import { Badge, Button, ExternalA, Spinner } from '../../../components/ui';
import { formatDateTime, relativeTime } from '../../../lib/format';
import { useDeliveries, useTestIntegration } from '../../delivery/api';
import { StepNumber } from '../parts';
import { DEVTOOLS_GUIDES } from './guides';
import { OutcomeBadge, RECORD_LABELS, RULE_SUBJECT, stepParts } from './meta';

/** The integration's webhook URL and secret as far as the UI knows them. */
export interface SetupValues {
  url: string;
  /** True when `url` is the masked form (the full URL is only returned on create and rotate). */
  urlMasked: boolean;
  /** The plain secret, only right after create or rotate. */
  secret: string | null;
  secretSource: SecretSource;
}

function Slot({ children, muted, copy }: { children: ReactNode; muted?: boolean; copy?: string }) {
  return (
    <span
      className={clsx(
        'mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-px align-middle font-mono text-[11.5px] break-all',
        muted ? 'border border-dashed border-zinc-700 text-zinc-500' : 'bg-zinc-800/80 text-zinc-100',
      )}
    >
      {children}
      {copy && <CopyButton text={copy} size="xs" />}
    </span>
  );
}

function secretSlot(info: DevtoolsProviderInfo, v: SetupValues | null): ReactNode {
  if (!v) return <Slot muted>{info.secretMode === 'generate' ? 'generated when you connect' : 'the provider’s secret'}</Slot>;
  if (v.secret) return <Slot copy={v.secret}>{v.secret}</Slot>;
  if (v.secretSource === 'opsvorn') return <Slot muted>the secret shown when you connected (rotate to issue a new one)</Slot>;
  if (v.secretSource === 'provider') return <Slot muted>the secret you saved in Opsvorn</Slot>;
  return <Slot muted>not set</Slot>;
}

function urlSlot(v: SetupValues | null): ReactNode {
  if (!v) return <Slot muted>webhook URL (shown after you connect)</Slot>;
  if (v.urlMasked) return <Slot muted>{v.url}</Slot>;
  return <Slot copy={v.url}>{v.url}</Slot>;
}

const isCommand = (step: string) => /^(curl|kubectl) /.test(step);

/** Provider-side setup: the exact URL and secret, the provider's own steps and the events to tick. */
export function SetupGuide({ info, values, compact }: { info: DevtoolsProviderInfo; values: SetupValues | null; compact?: boolean }) {
  const [ticked, setTicked] = useState<string[]>([]);
  const fresh = values && (!values.urlMasked || values.secret);
  return (
    <div className="flex flex-col gap-5" data-testid="devtools-setup">
      {fresh && (
        <div className="flex flex-col gap-3 rounded-xl border border-amber-500/25 bg-amber-500/[0.05] p-4">
          <FormGrid cols={1}>
            {!values.urlMasked && (
              <Field label="Webhook URL">
                <CopyField value={values.url} />
              </Field>
            )}
            {values.secret && (
              <Field label={info.secretLabel || 'Secret'}>
                <CopyField value={values.secret} />
              </Field>
            )}
          </FormGrid>
          <p className="text-xs leading-relaxed text-amber-200/80">
            Copy {values.secret ? 'both values' : 'the URL'} now. Opsvorn keeps only a hash of the URL token{values.secret ? ' and an encrypted copy of the secret' : ''}, so this is the only time they are
            shown. Rotating issues new ones.
          </p>
        </div>
      )}
      <ol className="flex flex-col gap-3">
        {info.steps.map((step, i) => (
          <li key={i} className="flex gap-3">
            <StepNumber n={i + 1} />
            <div className="min-w-0 flex-1 pt-0.5 text-[13px] leading-relaxed text-zinc-300">
              {isCommand(step) ? (
                <CodeBlock code={step.replace('{base}', window.location.origin)} wrap />
              ) : (
                stepParts(step).map((p, j) => ('text' in p ? <span key={j}>{p.text}</span> : <span key={j}>{p.slot === 'url' ? urlSlot(values) : secretSlot(info, values)}</span>))
              )}
            </div>
          </li>
        ))}
      </ol>
      <div>
        <div className="mb-2 flex items-baseline gap-2">
          <h4 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">Events to tick in {info.label}</h4>
          <span className="text-[11px] text-zinc-600">
            {ticked.length}/{info.events.length} done
          </span>
        </div>
        <div className={clsx('grid gap-x-4 gap-y-1.5', !compact && 'sm:grid-cols-2')} data-testid="devtools-events">
          {info.events.map((e) => (
            <Checkbox key={e} checked={ticked.includes(e)} onChange={(on) => setTicked((t) => (on ? [...t, e] : t.filter((x) => x !== e)))} label={<span className="text-[13px] text-zinc-300">{e}</span>} />
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-1.5 border-t border-zinc-800/80 pt-4 text-xs text-zinc-500">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="size-3.5 text-zinc-500" />
          <span>Authentication:</span>
          <code className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">{info.signature}</code>
        </div>
        <div>
          Payload reference: <ExternalA href={info.docsUrl}>{info.label} documentation</ExternalA>
          {DEVTOOLS_GUIDES.some((g) => g.id === info.id) && (
            <>
              {' · '}Commands and a signed test request:{' '}
              <Link to={`/data-sources?source=${info.id}`} className="text-accent-300 hover:underline">
                {info.label} guide
              </Link>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Polls the integration's deliveries until the provider's first one arrives. */
export function DeliveryWatcher({ integration }: { integration: Pick<DevtoolsIntegration, 'id'> }) {
  const latest = useDeliveries(integration.id, 5).data?.[0];
  if (!latest) {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-dashed border-zinc-700 px-4 py-3 text-[13px] text-zinc-400" data-testid="devtools-waiting">
        <Spinner />
        <div>
          <div className="text-zinc-300">Waiting for the first delivery…</div>
          <div className="text-xs text-zinc-500">This updates by itself every few seconds once the provider sends an event (most send a ping or test delivery right away).</div>
        </div>
      </div>
    );
  }
  const ok = latest.outcome === 'accepted' || latest.outcome === 'ignored' || latest.outcome === 'duplicate';
  return (
    <div className={clsx('flex items-start gap-3 rounded-xl border px-4 py-3 text-[13px]', ok ? 'border-emerald-500/25 bg-emerald-500/[0.05]' : 'border-rose-500/25 bg-rose-500/[0.05]')}>
      {ok ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-400" /> : <CircleX className="mt-0.5 size-4 shrink-0 text-rose-400" />}
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2 text-zinc-200">
          {ok ? 'Connected: the latest delivery arrived' : 'A delivery arrived but was rejected'} <span title={formatDateTime(latest.receivedAt)}>{relativeTime(latest.receivedAt)}</span>
          <OutcomeBadge outcome={latest.outcome} />
          <span className="font-mono text-xs text-zinc-400">{latest.event}</span>
        </div>
        {latest.reason && <div className="mt-0.5 text-xs text-zinc-400">{latest.reason}</div>}
      </div>
    </div>
  );
}

export function TestResultView({ result }: { result: DevtoolsTestResult }) {
  return (
    <div className={clsx('rounded-xl border p-4', result.ok ? 'border-emerald-500/25 bg-emerald-500/[0.04]' : 'border-rose-500/25 bg-rose-500/[0.05]')} data-testid="devtools-test-result">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        {result.ok ? <CircleCheck className="size-4 text-emerald-400" /> : <CircleX className="size-4 text-rose-400" />}
        <span className="font-medium text-zinc-100">{result.ok ? 'The sample went through the pipeline' : 'The sample was not accepted'}</span>
        <Badge tone="neutral" className="font-mono">
          HTTP {result.status}
        </Badge>
        <OutcomeBadge outcome={result.outcome} />
        <span className="font-mono text-xs text-zinc-400">{result.event}</span>
        <Badge tone={result.signatureChecked ? 'emerald' : 'amber'} icon={<ShieldCheck />}>
          {result.signatureChecked ? 'Signature verified' : 'URL token only'}
        </Badge>
      </div>
      {result.reason && <p className="mt-2 text-xs text-zinc-400">{result.reason}</p>}
      {result.records.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1 font-mono text-xs text-zinc-300">
          {result.records.map((r, i) => (
            <li key={i} className="flex gap-2">
              <span className="text-zinc-600">›</span>
              <span className="min-w-0 break-words">{r}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Sends a signed provider sample through the real pipeline as a dry run. */
export function TestPanel({ integration, info, disabled }: { integration: Pick<DevtoolsIntegration, 'id'>; info: DevtoolsProviderInfo; disabled?: boolean }) {
  const test = useTestIntegration();
  const events = info.sampleEvents ?? [];
  const [event, setEvent] = useState(events[0] ?? '');
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {events.length > 1 && (
          <Select inputSize="sm" value={event} onChange={(e) => setEvent(e.target.value)} options={events.map((e) => ({ value: e, label: e }))} aria-label="Sample event" className="w-56" />
        )}
        <Button size="sm" icon={<Send />} loading={test.isPending} disabled={disabled} onClick={() => test.mutate({ id: integration.id, event: event || undefined })}>
          Send test event
        </Button>
        <span className="text-xs text-zinc-500">Signs a sample {info.label} payload with this integration&apos;s secret and runs it through the webhook pipeline. Nothing is stored.</span>
      </div>
      {test.data && <TestResultView result={test.data} />}
    </div>
  );
}

interface RuleRow {
  match: string;
  value: string;
}

function validRegex(s: string): boolean {
  try {
    new RegExp(s, 'i');
    return true;
  } catch {
    return false;
  }
}

function RulesEditor({
  rows,
  onChange,
  matchPlaceholder,
  valuePlaceholder,
  suggestions,
  regex,
  readOnly,
  addLabel,
}: {
  rows: RuleRow[];
  onChange: (rows: RuleRow[]) => void;
  matchPlaceholder: string;
  valuePlaceholder: string;
  suggestions: string[];
  regex?: boolean;
  readOnly?: boolean;
  addLabel: string;
}) {
  const listId = useId();
  const set = (i: number, patch: Partial<RuleRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r, i) => {
        const bad = regex && r.match.trim() !== '' && !validRegex(r.match);
        return (
          <div key={i} className="flex items-center gap-1.5">
            <Input
              inputSize="sm"
              mono
              value={r.match}
              disabled={readOnly}
              placeholder={matchPlaceholder}
              onChange={(e) => set(i, { match: e.target.value })}
              className={clsx('min-w-0 flex-1', bad && 'border-rose-500/60!')}
              aria-invalid={bad || undefined}
              title={bad ? 'Not a valid regular expression' : undefined}
            />
            <span className="shrink-0 text-xs text-zinc-600">→</span>
            <Input inputSize="sm" mono value={r.value} disabled={readOnly} placeholder={valuePlaceholder} list={listId} onChange={(e) => set(i, { value: e.target.value })} className="min-w-0 basis-2/5" />
            {!readOnly && (
              <button
                type="button"
                aria-label="Remove rule"
                className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        );
      })}
      <datalist id={listId}>
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      {!readOnly && (
        <Button size="xs" variant="ghost" icon={<Plus />} className="w-fit" onClick={() => onChange([...rows, { match: '', value: '' }])}>
          {addLabel}
        </Button>
      )}
    </div>
  );
}

const ruleRows = <T extends { match: string }>(rules: T[], key: keyof T): RuleRow[] => rules.map((r) => ({ match: r.match, value: String(r[key] ?? '') }));
const cleanRows = (rows: RuleRow[]) => rows.map((r) => ({ match: r.match.trim(), value: r.value.trim() })).filter((r) => r.match && r.value);

export interface ConfigDraft {
  name: string;
  config: DevtoolsIntegrationConfig;
}

/** Turns editor rows back into a config; drops half-filled rules. */
export function draftConfig(base: DevtoolsIntegrationConfig, d: { services: RuleRow[]; envRules: RuleRow[]; branches: string[]; record: DevtoolsIntegrationConfig['record']; defaultService: string; defaultEnv: string }): DevtoolsIntegrationConfig {
  return {
    ...base,
    services: cleanRows(d.services).map((r) => ({ match: r.match, service: r.value })),
    envRules: cleanRows(d.envRules).map((r) => ({ match: r.match, env: r.value })),
    branches: d.branches,
    record: d.record,
    defaultService: d.defaultService.trim() || null,
    defaultEnv: d.defaultEnv.trim() || null,
  };
}

/** Service and environment mapping, branch filters, record kinds and defaults of one integration. */
export function ConfigEditor({
  info,
  initial,
  services,
  envs,
  readOnly,
  saving,
  onSave,
  showName = true,
  initialName = '',
  saveLabel = 'Save changes',
  requireDirty = true,
  extra,
  footer,
}: {
  info: DevtoolsProviderInfo;
  initial: DevtoolsIntegrationConfig;
  services: string[];
  envs: string[];
  readOnly?: boolean;
  saving?: boolean;
  onSave: (draft: ConfigDraft) => void;
  showName?: boolean;
  initialName?: string;
  saveLabel?: string;
  /** Keep the save button disabled until something changes. */
  requireDirty?: boolean;
  /** Fields rendered after the name (for example the secret on the connect form). */
  extra?: ReactNode;
  footer?: ReactNode;
}) {
  const typing = useTagDraft();
  const [name, setName] = useState(initialName);
  const [svc, setSvc] = useState<RuleRow[]>(() => ruleRows(initial.services, 'service'));
  const [envRules, setEnvRules] = useState<RuleRow[]>(() => ruleRows(initial.envRules, 'env'));
  const [branches, setBranches] = useState<string[]>(initial.branches);
  const [record, setRecord] = useState(initial.record);
  const [defaultService, setDefaultService] = useState(initial.defaultService ?? '');
  const [defaultEnv, setDefaultEnv] = useState(initial.defaultEnv ?? '');
  const svcList = useId();
  const envList = useId();
  const subject = RULE_SUBJECT[info.category];
  const badEnv = envRules.some((r) => r.match.trim() && !validRegex(r.match));
  const config = draftConfig(initial, { services: svc, envRules, branches, record, defaultService, defaultEnv });
  const dirty = name !== initialName || JSON.stringify(config) !== JSON.stringify(initial);
  const branchAware = info.produces.includes('commits') || info.produces.includes('pipelines');

  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (!readOnly && !badEnv) onSave({ name: name.trim(), config });
      }}
    >
      {showName && (
        <Field label="Name" hint="Shown in Opsvorn only, for example the organization or project this webhook covers.">
          <Input value={name} disabled={readOnly} onChange={(e) => setName(e.target.value)} placeholder={info.label} maxLength={200} />
        </Field>
      )}
      {extra}
      <Field
        label="Service rules"
        hint={
          <>
            {subject.label} → service. Globs such as <code className="font-mono">acme/checkout*</code>; the first match wins. Without a match Opsvorn uses a service whose definition names the repository,
            the default service, or a known service with the same name.
          </>
        }
      >
        <RulesEditor rows={svc} onChange={setSvc} matchPlaceholder={subject.placeholder} valuePlaceholder="service" suggestions={services} readOnly={readOnly} addLabel="Add service rule" />
      </Field>
      <Field label="Environment rules" hint="Provider environment name (a case-insensitive regular expression) → Opsvorn env. Unmatched names are kept as they are.">
        <RulesEditor rows={envRules} onChange={setEnvRules} matchPlaceholder="production|prod" valuePlaceholder="prod" suggestions={envs} regex readOnly={readOnly} addLabel="Add environment rule" />
      </Field>
      <FormGrid>
        <Field label="Default service" hint="Used when no rule or name matches.">
          <Input value={defaultService} disabled={readOnly} list={svcList} onChange={(e) => setDefaultService(e.target.value)} placeholder="none" />
          <datalist id={svcList}>
            {services.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </Field>
        <Field label="Default environment" hint="Used when the provider sends no environment.">
          <Input value={defaultEnv} disabled={readOnly} list={envList} onChange={(e) => setDefaultEnv(e.target.value)} placeholder="none" />
          <datalist id={envList}>
            {envs.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </Field>
      </FormGrid>
      {branchAware && (
        <Field label="Branches" hint="Globs such as main or release/*. Pushes and pipelines on other branches are acknowledged and ignored. Empty records every branch.">
          {readOnly ? (
            <div className="text-xs text-zinc-400">{branches.length ? branches.join(', ') : 'Every branch'}</div>
          ) : (
            <TagInput value={branches} onChange={setBranches} placeholder="main, release/*" />
          )}
        </Field>
      )}
      {info.produces.length > 1 && (
        <Field label="Record" hint="Turn off what you do not want stored; those events are acknowledged and ignored.">
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {info.produces.map((k: DevtoolsRecordKind) => (
              <Checkbox key={k} checked={record[k] !== false} disabled={readOnly} onChange={(on) => setRecord((r) => ({ ...r, [k]: on }))} label={RECORD_LABELS[k]} />
            ))}
          </div>
        </Field>
      )}
      {!readOnly && (
        <div className="flex flex-wrap items-center gap-2">
          {footer}
          <Button type="submit" variant="primary" loading={saving} disabled={(requireDirty && !dirty && !typing) || badEnv}>
            {saveLabel}
          </Button>
        </div>
      )}
    </form>
  );
}
